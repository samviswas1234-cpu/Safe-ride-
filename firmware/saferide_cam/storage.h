// SD card (SD_MMC in 1-bit mode, FAT32): sequence numbers, repair at boot, loop deletion.
//   /rec/NNNNNN.avi            rolling 30 s segments (oldest are deleted when space runs low)
//   /rec/broken/               segments that could not be repaired
//   /events/<boot>_<id>/       the crash segment and its event.json (never deleted automatically)
#pragma once
#include <Arduino.h>

#define SD_ROOT "/sdcard"

enum SdState : uint8_t { SD_MISSING = 0, SD_OK = 1, SD_FULL = 2, SD_WRITE_ERROR = 3 };
const char *sdStateName(SdState s);          // "missing" "ok" "full" "write_error" (the health report values)

bool storageMount();                         // mount (1-bit), create the folders; false = no card
void storageUnmount();
bool storageMounted();
uint32_t storageNextSeq();                   // allocate the next segment number
uint32_t storagePeekSeq();                   // the number the next allocation will return
void storageSeqPath(uint32_t seq, char *out, size_t n);
void storageTotals(uint32_t *totalMb, uint32_t *freeMb);
// Loop deletion below SD_DELETE_BELOW_MB free, down to SD_DELETE_UNTIL_MB. Never touches /events.
// Returns SD_FULL when free space is under SD_FULL_BELOW_MB and nothing is left to delete.
SdState storageMaintain(uint32_t *deleted, uint32_t *freeMb);
uint32_t storageEventsMb();                  // size of /events as of the last storageMaintain()
void storageRepair(uint32_t *repaired, uint32_t *moved);   // finish the newest unfinished segments
bool storageMoveBroken(const char *path);
bool storageRemoveTree(const char *dir);     // one directory with plain files (events clear)
