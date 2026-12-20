/* eslint-disable @typescript-eslint/no-explicit-any -- route answers */
// A slab's % is counted against ALL its stages, not only the ones started so far,
// and the tracker API and the customer app give the same number.
jest.mock("@/lib/db", () => ({ __esModule: true, default: jest.fn(async () => undefined) }));
jest.mock("@/lib/utils/redis-helpers", () => jest.requireActual("@/lib/testing/materialHarness").fakeRedisHelpers);
const mockSession = { current: null as any };
jest.mock("@/lib/auth", () => ({
  ...jest.requireActual("@/lib/auth"),
  checkValidClient: jest.fn(async () => mockSession.current),
}));
jest.mock("@/lib/auth/session", () => ({
  ...jest.requireActual("@/lib/auth/session"),
  projectAccessError: async () => null,
  recordAccessError: async () => null,
}));

import { Types } from "mongoose";
import { GET, POST, PUT } from "./route";
import { PATCH } from "./phase/route";
import { ConstructionTracker } from "@/lib/models/Xsite/construction-tracker";
import { MiniSection } from "@/lib/models/Xsite/mini-section";
import { FLOOR_PHASES, FOUNDATION_PHASES, slabProgress } from "@/lib/utils/constructionTracker";
import { getBuildingProgress, getProjectProgress, getSectionProgress } from "@/lib/services/customerProperties";
import { clearTestDatabase, startTestDatabase, stopTestDatabase } from "@/lib/testing/replSetDb";
import { call, ownerSession } from "@/lib/testing/materialHarness";

jest.setTimeout(60_000);

const PROJECT = "64b000000000000000000a01";
const TOWER = "64b000000000000000000d01";

const done = (name: string, progress = 100) => ({ name, progress });
const addSlab = async (name: string, extra: Record<string, unknown> = {}) =>
  String(
    (
      await MiniSection.create({
        name,
        projectId: PROJECT,
        sectionId: TOWER,
        projectDetails: { projectId: PROJECT, projectName: "Site" },
        mainSectionDetails: { sectionId: TOWER, sectionName: "Tower A" },
        ...extra,
      })
    )._id
  );
// A stored overallProgress of 100 stands for what the old rule saved
const addTracker = async (miniSectionId: string, phases: { name: string; progress: number }[]) =>
  ConstructionTracker.create({
    miniSectionId,
    projectId: PROJECT,
    projectName: "Site",
    sectionName: "Tower A",
    overallProgress: 100,
    phases: phases.map((p, order) => ({ ...p, order })),
  });
const read = (id: string) => call(GET, "GET", `/api/construction-tracker?miniSectionId=${id}`);
const patch = (body: Record<string, unknown>) => call(PATCH, "PATCH", "/api/construction-tracker/phase", body);

beforeAll(async () => {
  for (const level of ["log", "warn", "error", "info"] as const) jest.spyOn(console, level).mockImplementation(() => undefined);
  await startTestDatabase();
});
afterAll(stopTestDatabase);
beforeEach(async () => {
  await clearTestDatabase();
  mockSession.current = ownerSession;
});

describe("slabProgress", () => {
  it("counts the stages not started yet", () => {
    expect(slabProgress("Slab 1", [done("Column Work")])).toBe(7);
    expect(slabProgress("Foundation", [done("Excavation")])).toBe(11);
    expect(slabProgress("Slab 1", [])).toBe(0);
  });

  it("is 100 only when every stage is done", () => {
    const all = FLOOR_PHASES.map((n) => done(n));
    expect(slabProgress("Slab 1", all)).toBe(100);
    expect(slabProgress("Slab 1", [...all.slice(1), done("Column Work", 95)])).toBe(99);
    expect(slabProgress("Foundation", FOUNDATION_PHASES.map((n) => done(n)))).toBe(100);
  });

  it("counts a custom stage as one more, and ignores capitals", () => {
    const all = FLOOR_PHASES.map((n) => done(n.toUpperCase()));
    expect(slabProgress("Slab 1", [...all, done("Lift shaft", 0)])).toBe(94);
  });
});

describe("tracker API", () => {
  it("answers the counted % for a record saved by the old rule", async () => {
    const slab = await addSlab("Slab 1");
    await addTracker(slab, [done("Column Work")]);
    expect((await read(slab)).body.data.overallProgress).toBe(7);
  });

  it("answers the counted % after an update and after adding a stage", async () => {
    const slab = await addSlab("Slab 1");
    const tracker = await addTracker(slab, [done("Column Work", 0)]);
    const res = await patch({ miniSectionId: slab, phaseId: String(tracker.phases[0]._id), progress: 100, status: "COMPLETED" });
    expect(res.body.data.overallProgress).toBe(7);
    const added = await call(PUT, "PUT", "/api/construction-tracker", { miniSectionId: slab, phaseName: "Brickwork" });
    expect(added.body.data.overallProgress).toBe(7);
  });

  it("refuses a % outside 0 to 100", async () => {
    const slab = await addSlab("Slab 1");
    const tracker = await addTracker(slab, [done("Slab Work", 0)]);
    await ConstructionTracker.updateOne({ _id: tracker._id }, { $push: { "phases.0.subPhases": { name: "Shuttering" } } });
    const phaseId = String(tracker.phases[0]._id);
    const sub = String((await ConstructionTracker.findById(tracker._id))!.phases[0].subPhases[0]._id);
    for (const progress of [101, -1, "50", null]) {
      expect((await patch({ miniSectionId: slab, phaseId, progress })).status).toBe(400);
    }
    expect((await patch({ miniSectionId: slab, phaseId, subPhases: [{ id: sub, progress: 150 }] })).status).toBe(400);
    expect((await ConstructionTracker.findById(tracker._id))!.phases[0].progress).toBe(0);
  });

  it("starts a Foundation slab with Excavation even when the building's name is sent", async () => {
    const slab = await addSlab("Foundation");
    const res = await call(POST, "POST", "/api/construction-tracker", {
      miniSectionId: slab, projectId: PROJECT, projectName: "Site", sectionName: "Tower A",
    });
    expect(res.body.data.phases[0].name).toBe("Excavation");
  });
});

describe("customer numbers", () => {
  it("uses the same % for the building ring and the stage list", async () => {
    await addSlab("Foundation", { isCompleted: true });
    const slab = await addSlab("Slab 1");
    await addTracker(slab, [done("Column Work")]);
    expect((await getBuildingProgress([TOWER])).get(TOWER)!.overallProgress).toBe(54);
    const section = await getSectionProgress(TOWER);
    expect(section.stages.map((s) => s.progress)).toEqual([100, 7]);
  });

  it("averages a project over its existing slabs only", async () => {
    expect(await getProjectProgress(PROJECT)).toBeNull();
    const slab = await addSlab("Slab 1");
    await addSlab("Slab 2"); // never opened: 0
    await addSlab("Slab 3", { isCompleted: true });
    await addTracker(slab, [done("Column Work")]);
    await addTracker(String(new Types.ObjectId()), [done("Column Work")]); // its slab was deleted
    expect(await getProjectProgress(PROJECT)).toBe(36);
  });
});
