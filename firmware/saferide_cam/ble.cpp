// BLE Nordic UART Service for the SafeRide firmware (see ble.h). NimBLE-Arduino 2.x API.
#include "ble.h"
#include <NimBLEDevice.h>
#include <esp_system.h>
#if __has_include(<esp_mac.h>)
#include <esp_mac.h>          // ESP_MAC_BT and esp_read_mac() moved here in newer cores
#endif
#include <freertos/FreeRTOS.h>
#include <freertos/queue.h>

#define NUS_SERVICE_UUID "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define NUS_RX_UUID      "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"   // phone -> device (write)
#define NUS_TX_UUID      "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"   // device -> phone (notify)

#define BLE_RX_QUEUE_LEN   512      // bytes written by the phone, waiting for the main loop
#define BLE_TX_RING_SIZE   2048     // JSON lines waiting to be notified (about 4 full lines)
#define BLE_MAX_CHUNK      244      // never more than this per notification
#define BLE_PUMP_CHUNKS    6        // notifications per blePump() call, so loop() stays quick
#define BLE_NO_CONN        0xFFFF   // BLE_HS_CONN_HANDLE_NONE

static NimBLEServer *g_server = NULL;
static NimBLECharacteristic *g_tx = NULL;
static QueueHandle_t g_rxQ = NULL;       // uint8_t, filled by the host task
static QueueHandle_t g_evQ = NULL;       // uint8_t BLE_EVT_*, filled by the host task
static volatile bool g_rxDropped = false;

// Connection state. Written by the host task callbacks, read by the main loop.
static volatile uint16_t g_conn = BLE_NO_CONN;   // the one accepted connection
static volatile bool g_sub = false;              // phone subscribed to TX notifications
static volatile bool g_enc = false;              // link is encrypted (bonded or just paired)
static volatile int g_bondsAtConnect = 0;        // bond count when the link came up

static volatile bool g_windowClosed = false;     // latched: millis() wraps after 49 days
static volatile uint32_t g_windowEnd = BLE_PAIRING_WINDOW_MS;   // millis() when new bonds stop being accepted

// Pending "unbond" request (main loop only). The ack for the command is still in the TX ring when
// bleUnbondAll() is called, so the bonds are deleted and the phone dropped a moment later.
static bool g_unbondPending = false;
static unsigned long g_unbondMs = 0;             // when it was requested
static unsigned long g_unbondEmptyMs = 0;        // when the TX ring became empty (0 = not yet)
#define BLE_UNBOND_MAX_WAIT_MS  1500UL           // give up waiting for the ring after this long
#define BLE_UNBOND_FLUSH_MS     250UL            // after the ring is empty: let the stack send it

// TX ring (main loop only, so no locking).
static uint8_t g_ring[BLE_TX_RING_SIZE];
static size_t g_head = 0, g_tail = 0, g_used = 0;

// Latch the pairing window shut for good once it has elapsed.
static bool pairingOpen() {
  if (!g_windowClosed && (int32_t)(millis() - g_windowEnd) >= 0) g_windowClosed = true;
  return !g_windowClosed;
}

void bleOpenPairingWindow() {
  g_windowEnd = millis() + BLE_PAIRING_WINDOW_MS;
  g_windowClosed = false;
}

bool blePairingOpen() { return pairingOpen(); }

static void postEvent(uint8_t ev) {
  if (g_evQ) xQueueSend(g_evQ, &ev, 0);
}

static void startAdvertising() {
  NimBLEAdvertising *adv = NimBLEDevice::getAdvertising();
  if (!adv->isAdvertising()) adv->start();
}

// A freshly created bond outside the pairing window is removed again and the peer dropped.
static void rejectNewBond(NimBLEConnInfo &ci) {
  NimBLEDevice::deleteBond(ci.getIdAddress());
  g_server->disconnect(ci);
}

class ServerCb : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *srv, NimBLEConnInfo &ci) override {
    if (g_conn != BLE_NO_CONN) { srv->disconnect(ci); return; }   // one phone at a time
    // Outside the pairing window only known peers may stay. A bonded phone that uses a
    // resolvable private address is not recognisable yet (the host resolves it only after
    // encryption), so those get through here and are checked in onAuthenticationComplete.
    if (!pairingOpen() && !NimBLEDevice::isBonded(ci.getIdAddress()) && !ci.getIdAddress().isRpa()) {
      srv->disconnect(ci);
      return;
    }
    g_sub = false;
    g_enc = ci.isEncrypted();
    g_bondsAtConnect = NimBLEDevice::getNumBonds();
    g_conn = ci.getConnHandle();
    postEvent(BLE_EVT_CONNECTED);
    NimBLEDevice::startSecurity(ci.getConnHandle());   // make the phone pair/encrypt right away
  }

  void onDisconnect(NimBLEServer *srv, NimBLEConnInfo &ci, int reason) override {
    (void)srv; (void)reason;
    if (ci.getConnHandle() == g_conn) {
      g_conn = BLE_NO_CONN;
      g_sub = false;
      g_enc = false;
      postEvent(BLE_EVT_DISCONNECTED);
    }
    if (g_conn == BLE_NO_CONN) startAdvertising();
  }

  void onAuthenticationComplete(NimBLEConnInfo &ci) override {
    if (ci.getConnHandle() != g_conn) return;
    if (!ci.isEncrypted()) { g_server->disconnect(ci); return; }
    // A new bond shows up as one more entry in the bond store (it can only hide when the
    // store is full: the stack then evicts the oldest bond and the count stays equal).
    if (!pairingOpen() && NimBLEDevice::getNumBonds() > g_bondsAtConnect) {
      rejectNewBond(ci);
      return;
    }
    g_enc = true;
  }
};

class RxCb : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *chr, NimBLEConnInfo &ci) override {
    // Ignore anything from a link that is not the accepted, encrypted one. The characteristic
    // also demands encryption (WRITE_ENC), this is the second line of defence.
    if (ci.getConnHandle() != g_conn || !ci.isEncrypted()) return;
    const NimBLEAttValue &v = chr->getValue();
    const uint8_t *d = v.data();
    for (size_t i = 0; i < v.size(); i++) {
      if (!g_rxQ || xQueueSend(g_rxQ, &d[i], 0) != pdTRUE) g_rxDropped = true;
    }
  }
};

class TxCb : public NimBLECharacteristicCallbacks {
  void onSubscribe(NimBLECharacteristic *chr, NimBLEConnInfo &ci, uint16_t subValue) override {
    (void)chr;
    if (ci.getConnHandle() == g_conn) g_sub = (subValue & 1) != 0;   // bit 0 = notifications
  }
};

static ServerCb serverCb;
static RxCb rxCb;
static TxCb txCb;

void bleBegin() {
  g_rxQ = xQueueCreate(BLE_RX_QUEUE_LEN, sizeof(uint8_t));
  g_evQ = xQueueCreate(8, sizeof(uint8_t));
  if (!g_rxQ || !g_evQ) return;

  // Name = last 2 bytes of the Bluetooth MAC, which is also the BLE address NimBLE uses.
  uint8_t mac[6] = {0};
  esp_read_mac(mac, ESP_MAC_BT);
  char name[16];
  snprintf(name, sizeof(name), "SafeRide-%02X%02X", mac[4], mac[5]);

  NimBLEDevice::init(name);
  // LE Secure Connections with bonding, "Just Works" (the board has no display or keys).
  NimBLEDevice::setSecurityAuth(true, false, true);
  NimBLEDevice::setSecurityIOCap(BLE_HS_IO_NO_INPUT_OUTPUT);
  NimBLEDevice::setSecurityInitKey(BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID);
  NimBLEDevice::setSecurityRespKey(BLE_SM_PAIR_KEY_DIST_ENC | BLE_SM_PAIR_KEY_DIST_ID);
  NimBLEDevice::setMTU(247);                       // ask for a big MTU; the phone decides

  g_server = NimBLEDevice::createServer();
  g_server->setCallbacks(&serverCb, false);
  g_server->advertiseOnDisconnect(false);          // onDisconnect restarts it only when idle

  NimBLEService *svc = g_server->createService(NUS_SERVICE_UUID);
  g_tx = svc->createCharacteristic(NUS_TX_UUID, NIMBLE_PROPERTY::NOTIFY);
  g_tx->setCallbacks(&txCb);
  NimBLECharacteristic *rx = svc->createCharacteristic(
      NUS_RX_UUID, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR | NIMBLE_PROPERTY::WRITE_ENC);
  rx->setCallbacks(&rxCb);
  g_server->start();                               // registers the GATT table (services start with it)

  // The 128-bit UUID plus flags take 21 of the 31 advertising bytes; the name goes in the
  // scan response.
  NimBLEAdvertising *adv = NimBLEDevice::getAdvertising();
  NimBLEAdvertisementData ad, sr;
  ad.setFlags(BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP);
  ad.addServiceUUID(NUS_SERVICE_UUID);
  sr.setName(name);
  adv->setAdvertisementData(ad);
  adv->setScanResponseData(sr);
  adv->start();
}

static bool linkReady() {
  return g_conn != BLE_NO_CONN && g_sub && g_enc;
}

void bleSendLine(const char *b, size_t n) {
  if (!g_server || !linkReady() || n == 0 || n > BLE_TX_RING_SIZE - g_used) return;
  for (size_t i = 0; i < n; i++) {
    g_ring[g_head] = (uint8_t)b[i];
    g_head = (g_head + 1) % BLE_TX_RING_SIZE;
  }
  g_used += n;
}

// Delete every bond and drop the current phone (main loop only).
static void doUnbond() {
  g_unbondPending = false;
  NimBLEDevice::deleteAllBonds();
  uint16_t conn = g_conn;
  if (g_server && conn != BLE_NO_CONN) g_server->disconnect(conn);   // onDisconnect restarts advertising
}

void bleUnbondAll() {
  if (!g_server) return;
  if (!linkReady()) { doUnbond(); return; }        // nobody to send the ack to: act now
  g_unbondPending = true;
  g_unbondMs = millis();
  g_unbondEmptyMs = 0;
}

void blePump() {
  pairingOpen();                                   // keep the latch current
  if (!g_server) return;
  if (g_unbondPending) {
    // Wait (without blocking) until the ack has left the ring and had time to go out, then act.
    unsigned long now = millis();
    if (g_used == 0 && g_unbondEmptyMs == 0) g_unbondEmptyMs = now ? now : 1;
    if ((g_unbondEmptyMs != 0 && now - g_unbondEmptyMs >= BLE_UNBOND_FLUSH_MS) ||
        now - g_unbondMs >= BLE_UNBOND_MAX_WAIT_MS || !linkReady()) {
      doUnbond();
      return;
    }
  }
  if (!linkReady()) {                              // nobody listening: forget what is queued
    g_head = g_tail = g_used = 0;
    return;
  }
  uint16_t conn = g_conn;
  uint16_t mtu = g_server->getPeerMTU(conn);
  size_t chunk = (mtu > 23 ? mtu : 23) - 3;
  if (chunk > BLE_MAX_CHUNK) chunk = BLE_MAX_CHUNK;
  uint8_t tmp[BLE_MAX_CHUNK];
  for (int k = 0; k < BLE_PUMP_CHUNKS && g_used > 0; k++) {
    size_t len = g_used < chunk ? g_used : chunk;
    for (size_t i = 0; i < len; i++) tmp[i] = g_ring[(g_tail + i) % BLE_TX_RING_SIZE];
    if (!g_tx->notify(tmp, len, conn)) break;      // stack buffers full: retry on the next call
    g_tail = (g_tail + len) % BLE_TX_RING_SIZE;
    g_used -= len;
  }
}

bool blePopRx(uint8_t *c) {
  return g_rxQ && xQueueReceive(g_rxQ, c, 0) == pdTRUE;
}

bool bleRxDropped() {
  bool d = g_rxDropped;
  g_rxDropped = false;
  return d;
}

bool blePopEvent(uint8_t *ev) {
  return g_evQ && xQueueReceive(g_evQ, ev, 0) == pdTRUE;
}

// Commands a bonded phone may send. The channel is safe to extend because RX writes are accepted
// only on an encrypted link and new bonds only inside the pairing window. ssid and pass are
// allowed so the phone app can hand over the hotspot once; their values are never echoed (config
// reports only ssid and pass_set) and never printed. cloud on|off and clips are allowed too.
// token, url, sim, selftest, events (clear) and pair stay USB-only: the upload token must never
// travel over BLE, and fake positions or deleting evidence must not be possible from the air.
// prove is allowed: its reply is an HMAC that cannot be turned back into the token, and it only
// helps with a nonce the backend issued to the device's owner. unbond is allowed: only an
// already bonded, encrypted phone can send it, and it only removes bonds ("Forget device").
bool bleAllowedCommand(const char *word) {
  static const char *const names[] = {"status", "diag", "config", "cancel", "crash", "interval", "forget", "help",
                                      "prove", "unbond", "ssid", "pass", "clips", "cloud"};
  for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
    if (strcmp(word, names[i]) == 0) return true;
  }
  return false;
}
