/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as admin from "../admin.js";
import type * as alerts from "../alerts.js";
import type * as alertsSend from "../alertsSend.js";
import type * as crons from "../crons.js";
import type * as deviceApi from "../deviceApi.js";
import type * as devices from "../devices.js";
import type * as events from "../events.js";
import type * as http from "../http.js";
import type * as lib_alerts from "../lib/alerts.js";
import type * as lib_claim from "../lib/claim.js";
import type * as lib_clip from "../lib/clip.js";
import type * as lib_device from "../lib/device.js";
import type * as lib_deviceToken from "../lib/deviceToken.js";
import type * as lib_hash from "../lib/hash.js";
import type * as lib_ingest from "../lib/ingest.js";
import type * as lib_link from "../lib/link.js";
import type * as lib_owner from "../lib/owner.js";
import type * as lib_profile from "../lib/profile.js";
import type * as lib_release from "../lib/release.js";
import type * as lib_report from "../lib/report.js";
import type * as lib_sos from "../lib/sos.js";
import type * as lib_validate from "../lib/validate.js";
import type * as migrations from "../migrations.js";
import type * as profile from "../profile.js";
import type * as telemetry from "../telemetry.js";
import type * as testHelpers from "../testHelpers.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  admin: typeof admin;
  alerts: typeof alerts;
  alertsSend: typeof alertsSend;
  crons: typeof crons;
  deviceApi: typeof deviceApi;
  devices: typeof devices;
  events: typeof events;
  http: typeof http;
  "lib/alerts": typeof lib_alerts;
  "lib/claim": typeof lib_claim;
  "lib/clip": typeof lib_clip;
  "lib/device": typeof lib_device;
  "lib/deviceToken": typeof lib_deviceToken;
  "lib/hash": typeof lib_hash;
  "lib/ingest": typeof lib_ingest;
  "lib/link": typeof lib_link;
  "lib/owner": typeof lib_owner;
  "lib/profile": typeof lib_profile;
  "lib/release": typeof lib_release;
  "lib/report": typeof lib_report;
  "lib/sos": typeof lib_sos;
  "lib/validate": typeof lib_validate;
  migrations: typeof migrations;
  profile: typeof profile;
  telemetry: typeof telemetry;
  testHelpers: typeof testHelpers;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {};
