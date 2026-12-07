// The emergency medical profile: validation, partial updates, and who can see it.
import { convexTest } from "convex-test";
import { beforeEach, describe, expect, test } from "vitest";
import { api } from "./_generated/api";
import schema from "./schema";
import { isValidDateOfBirth } from "./lib/profile";
import type { T } from "./testHelpers";

const modules = import.meta.glob("./**/*.*s");

let t: T;
const alice = () => t.withIdentity({ subject: "user_alice" });
const bob = () => t.withIdentity({ subject: "user_bob" });
const rows = () => t.run((ctx) => ctx.db.query("riderProfiles").collect());

beforeEach(() => {
  t = convexTest(schema, modules);
});

describe("profile.get and profile.save", () => {
  test("nothing saved yet reads as null", async () => {
    expect(await alice().query(api.profile.get, {})).toBeNull();
  });

  test("save then get, with empty strings for unset text and null for no birth date", async () => {
    const before = Date.now();
    const r = await alice().mutation(api.profile.save, { fullName: "  Ravi Kumar ", bloodGroup: "AB-", allergies: "Peanuts" });
    expect(r).toMatchObject({ success: true });
    expect((r as { updated_at: number }).updated_at).toBeGreaterThanOrEqual(before);
    expect(await alice().query(api.profile.get, {})).toEqual({
      full_name: "Ravi Kumar", blood_group: "AB-", allergies: "Peanuts", conditions: "", medications: "",
      emergency_notes: "", date_of_birth: null, updated_at: (r as { updated_at: number }).updated_at,
    });
  });

  test("omitted fields stay, empty strings clear, and there is still one row", async () => {
    await alice().mutation(api.profile.save, { fullName: "Ravi", allergies: "Peanuts", dateOfBirth: "1990-05-17", bloodGroup: "O+" });
    await alice().mutation(api.profile.save, { conditions: "Asthma" });
    expect(await alice().query(api.profile.get, {})).toMatchObject({
      full_name: "Ravi", allergies: "Peanuts", conditions: "Asthma", date_of_birth: "1990-05-17", blood_group: "O+",
    });
    await alice().mutation(api.profile.save, { allergies: "", dateOfBirth: "", bloodGroup: "" });
    expect(await alice().query(api.profile.get, {})).toMatchObject({
      full_name: "Ravi", allergies: "", conditions: "Asthma", date_of_birth: null, blood_group: "",
    });
    expect(await rows()).toHaveLength(1);
    expect((await rows())[0].allergies).toBeUndefined();
  });

  test("length limits, with the field named in the error", async () => {
    const tooLong = async (field: string, max: number, label: string) => {
      expect(await alice().mutation(api.profile.save, { [field]: "x".repeat(max + 1) }))
        .toEqual({ success: false, error: `${label} is too long (max ${max} characters).` });
      expect((await alice().mutation(api.profile.save, { [field]: "x".repeat(max) })).success).toBe(true);
    };
    await tooLong("fullName", 80, "Full name");
    await tooLong("allergies", 300, "Allergies");
    await tooLong("conditions", 300, "Conditions");
    await tooLong("medications", 300, "Medications");
    await tooLong("emergencyNotes", 500, "Emergency notes");
    // Whitespace around the text does not count against the limit.
    expect((await alice().mutation(api.profile.save, { fullName: ` ${"x".repeat(80)} ` })).success).toBe(true);
  });

  test("a rejected save changes nothing", async () => {
    await alice().mutation(api.profile.save, { fullName: "Ravi" });
    const r = await alice().mutation(api.profile.save, { fullName: "Changed", allergies: "x".repeat(301) });
    expect(r.success).toBe(false);
    expect(await alice().query(api.profile.get, {})).toMatchObject({ full_name: "Ravi" });
  });

  test("blood group must be a known value", async () => {
    for (const ok of ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "Unknown", ""]) {
      expect((await alice().mutation(api.profile.save, { bloodGroup: ok })).success, ok).toBe(true);
    }
    for (const bad of ["C+", "a+", "O", "AB", "Zero"]) {
      const r = await alice().mutation(api.profile.save, { bloodGroup: bad });
      expect(r, bad).toMatchObject({ success: false });
      expect((r as { error: string }).error).toContain("Blood group must be one of");
    }
  });

  test("date of birth must be a real past date as YYYY-MM-DD", async () => {
    expect((await alice().mutation(api.profile.save, { dateOfBirth: "2000-02-29" })).success).toBe(true);
    for (const bad of ["2001-02-29", "2000-13-01", "17-05-1990", "1990/05/17", "1899-12-31", "2999-01-01", "yesterday"]) {
      expect(await alice().mutation(api.profile.save, { dateOfBirth: bad }), bad)
        .toEqual({ success: false, error: "Date of birth must be a past date as YYYY-MM-DD." });
    }
    expect(isValidDateOfBirth("2026-12-05", Date.UTC(2026, 11, 5, 12))).toBe(true);
    expect(isValidDateOfBirth("2026-12-06", Date.UTC(2026, 11, 5, 12))).toBe(false);
  });

  test("control characters are stripped, line breaks kept in notes only", async () => {
    await alice().mutation(api.profile.save, { fullName: "Ra\u0000vi\nKumar", emergencyNotes: "a\r\nb\u0007c" });
    expect(await alice().query(api.profile.get, {})).toMatchObject({ full_name: "Ravi Kumar", emergency_notes: "a\nbc" });
  });
});

describe("who can see it", () => {
  test("signed out: get is null and save is refused", async () => {
    await alice().mutation(api.profile.save, { fullName: "Ravi" });
    expect(await t.query(api.profile.get, {})).toBeNull();
    expect(await t.mutation(api.profile.save, { fullName: "Hacker" })).toEqual({ success: false, error: "Sign in first." });
    expect(await rows()).toHaveLength(1);
  });

  test("another user sees neither the data nor that it exists, and cannot change it", async () => {
    await alice().mutation(api.profile.save, { fullName: "Ravi", allergies: "Peanuts" });
    expect(await bob().query(api.profile.get, {})).toBeNull();
    await bob().mutation(api.profile.save, { fullName: "Bob" });
    expect(await bob().query(api.profile.get, {})).toMatchObject({ full_name: "Bob", allergies: "" });
    expect(await alice().query(api.profile.get, {})).toMatchObject({ full_name: "Ravi", allergies: "Peanuts" });
    expect(await rows()).toHaveLength(2);
  });
});
