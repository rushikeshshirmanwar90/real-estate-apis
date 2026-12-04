// Project data and calls for the owner portal's Projects tab.
// Reads use /api/portal/projects (list) and /api/project/[id] (detail);
// writes go through the same /api/project* routes the Xsite app uses.

import { apiRequest } from "@/lib/portal/api";

export type ProjectStatus = "ongoing" | "upcoming" | "completed";

export const PROJECT_STATUSES: { value: ProjectStatus; label: string }[] = [
  { value: "ongoing", label: "Ongoing" },
  { value: "upcoming", label: "Upcoming" },
  { value: "completed", label: "Completed" },
];

export type SectionKind = "building" | "row house" | "other";

export interface SiteEngineer {
  name?: string;
  phoneNumber?: string;
}

export interface Amenity {
  icon: string;
  name: string;
}

export interface AssignedStaff {
  _id: string;
  fullName: string;
  monthlyPayment?: number;
}

export interface ProjectSection {
  _id?: string;
  sectionId: string;
  name: string;
  type: string;
  isCompleted?: boolean;
}

export interface CostEntry {
  _id?: string;
  name?: string;
  title?: string;
  type?: string;
  unit?: string;
  qnt?: number;
  count?: number;
  perUnitCost?: number;
  perLaborCost?: number;
  totalCost?: number;
  amount?: number;
  addedAt?: string;
  createdAt?: string;
}

export interface ProjectSummary {
  _id: string;
  name: string;
  description?: string;
  address: string;
  area?: string;
  city?: string;
  state?: string;
  projectType?: ProjectStatus;
  isCompleted?: boolean;
  budget?: number;
  spent?: number;
  progress?: number;
  siteEngineer?: SiteEngineer;
  coverImage?: string;
  imageCount: number;
  sections: { type: string; isCompleted?: boolean }[];
  staffCount: number;
  materialCost: number;
  laborCost: number;
  otherCost: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface Project {
  _id: string;
  clientId: string;
  name: string;
  description?: string;
  address: string;
  area?: string;
  city?: string;
  state?: string;
  projectType?: ProjectStatus;
  isCompleted?: boolean;
  budget?: number;
  spent?: number;
  progress?: number;
  latitude?: number;
  longitude?: number;
  images?: string[];
  amenities?: Amenity[];
  siteEngineer?: SiteEngineer;
  assignedStaff?: AssignedStaff[];
  section?: ProjectSection[];
  MaterialUsed?: CostEntry[];
  Labors?: CostEntry[];
  OtherCosts?: CostEntry[];
  createdAt?: string;
  updatedAt?: string;
}

/** Fields the portal edits on a project (sent to POST/PUT /api/project). */
export interface ProjectInput {
  name: string;
  description: string;
  projectType: ProjectStatus;
  address: string;
  area: string;
  city: string;
  state: string;
  budget: number | null;
  progress: number | null;
  latitude: number | null;
  longitude: number | null;
  images: string[];
  amenities: Amenity[];
  siteEngineer: { name: string; phoneNumber: string };
}

export interface StaffMember {
  _id: string;
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber?: string | number;
  role: string;
}

/** Recorded on the activity log by /api/project (see extractUserInfo). */
export interface ActingUser {
  userId: string;
  fullName: string;
  email: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** projectType and isCompleted are both stored; treat either as completed. */
export const statusOf = (p: { projectType?: ProjectStatus; isCompleted?: boolean }): ProjectStatus =>
  p.isCompleted ? "completed" : p.projectType ?? "ongoing";

// Section types are stored as written by each route ("Buildings", "rowhouse",
// "other"), so normalise them the way the Project model's pre-validate does.
export const sectionKind = (type: string): SectionKind => {
  const t = (type || "").toLowerCase();
  if (t.includes("build")) return "building";
  if (t.includes("row")) return "row house";
  return "other";
};

export const SECTION_LABELS: Record<SectionKind, { one: string; many: string }> = {
  building: { one: "Building", many: "Buildings" },
  "row house": { one: "Row house", many: "Row houses" },
  other: { one: "Other area", many: "Other areas" },
};

export const formatINR = (n?: number, compact = false) => {
  const value = n || 0;
  if (compact && Math.abs(value) >= 1e5) {
    // Up to 2 decimals without trailing zeros: ₹9 Cr, ₹14.2 Cr, ₹1.35 L
    const short = (n: number) => String(Number(n.toFixed(2)));
    return Math.abs(value) >= 1e7 ? `₹${short(value / 1e7)} Cr` : `₹${short(value / 1e5)} L`;
  }
  return `₹${Math.round(value).toLocaleString("en-IN")}`;
};

export const formatDate = (d?: string | Date) =>
  d ? new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—";

export const locationOf = (p: { area?: string; city?: string; state?: string }) =>
  [p.area, p.city, p.state].filter(Boolean).join(", ");

// ---------------------------------------------------------------------------
// Calls
// ---------------------------------------------------------------------------

export const fetchProjects = async (): Promise<ProjectSummary[]> =>
  (await apiRequest<{ data: ProjectSummary[] }>("/api/portal/projects")).data;

export const fetchProject = async (id: string, clientId: string): Promise<Project> =>
  (await apiRequest<{ data: Project }>(`/api/project/${id}?clientId=${clientId}`)).data;

export const createProject = async (clientId: string, input: ProjectInput, user: ActingUser): Promise<Project> =>
  (await apiRequest<{ data: Project }>("/api/project", { method: "POST", body: { ...input, clientId, user } })).data;

export const updateProject = async (id: string, changes: Partial<Project> | ProjectInput, user: ActingUser): Promise<Project> =>
  (await apiRequest<{ data: Project }>(`/api/project/${id}`, { method: "PUT", body: { ...changes, user } })).data;

export const setProjectStatus = (id: string, status: ProjectStatus, user: ActingUser) =>
  updateProject(id, { projectType: status, isCompleted: status === "completed" }, user);

export const deleteProject = async (id: string) => {
  await apiRequest(`/api/project/${id}`, { method: "DELETE" });
};

export const fetchStaff = async (clientId: string): Promise<StaffMember[]> =>
  (await apiRequest<{ data: StaffMember[] }>(`/api/users/staff?clientId=${clientId}&skipCache=1`)).data ?? [];

// --- Sections: each kind has its own route --------------------------------

export interface BuildingInput {
  name: string;
  description: string;
  slabsCount: number;
  hasTerrace: boolean;
  hasBasement: boolean;
  hasGroundFloor: boolean;
}

export interface RowHouseInput {
  name: string;
  description: string;
  totalHouse: number;
  area?: number;
}

export interface OtherSectionInput {
  name: string;
  description: string;
  area?: number;
}

const SECTION_ROUTES: Record<SectionKind, string> = {
  building: "/api/building",
  "row house": "/api/rowHouse",
  other: "/api/otherSection",
};

export const createSection = async (
  kind: SectionKind,
  project: { _id: string; clientId: string },
  input: BuildingInput | RowHouseInput | OtherSectionInput
) => {
  await apiRequest(SECTION_ROUTES[kind], {
    method: "POST",
    body: { ...input, projectId: project._id, clientId: project.clientId },
  });
};

export const fetchSectionDetail = async (kind: SectionKind, sectionId: string): Promise<any> =>
  (await apiRequest<{ data: any }>(`${SECTION_ROUTES[kind]}?id=${sectionId}`)).data;

export const updateSection = async (kind: SectionKind, projectId: string, sectionId: string, changes: Record<string, unknown>) => {
  // The building route takes ?id=, the others ?sectionId=
  const query = kind === "building" ? `id=${sectionId}&projectId=${projectId}` : `sectionId=${sectionId}&projectId=${projectId}`;
  await apiRequest(`${SECTION_ROUTES[kind]}?${query}`, { method: "PUT", body: changes });
};

/** Row houses have no completion endpoint; buildings and other areas do. */
export const canCompleteSection = (kind: SectionKind) => kind !== "row house";

export const setSectionCompleted = async (kind: SectionKind, sectionId: string, isCompleted: boolean, clientId: string) => {
  await apiRequest(SECTION_ROUTES[kind], { method: "PATCH", body: { id: sectionId, isCompleted, clientId } });
};

export const deleteSection = async (kind: SectionKind, projectId: string, sectionId: string) => {
  await apiRequest(`${SECTION_ROUTES[kind]}?projectId=${projectId}&sectionId=${sectionId}`, { method: "DELETE" });
};
