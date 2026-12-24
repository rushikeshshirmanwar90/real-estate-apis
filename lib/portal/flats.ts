// Calls for the owner portal's floors-and-flats screen.
import { apiRequest } from "@/lib/portal/api";
import type { FlatLayout, Floor, FloorChanges, UnitChanges } from "@/lib/utils/flats";

export interface BuildingDetail {
  _id: string;
  name: string;
  description: string;
  images: string[];
  /** Floors above ground */
  totalFloors: number;
  /** Slabs in the building's work stages; one floor above ground each */
  slabs: number;
  hasBasement: boolean;
  hasGroundFloor: boolean;
  floors: Floor[];
  project: { _id: string; name: string; address?: string; area?: string; city?: string; state?: string; images: string[] };
}

const call = async <T = BuildingDetail>(path: string, method = "GET", body?: unknown): Promise<T> =>
  (await apiRequest<{ data: T }>(path, { method, body })).data;
const url = (id: string, part = "") => `/api/portal/buildings/${id}${part}`;

// Each change returns the whole building as it now stands
export const fetchBuilding = (id: string) => call(url(id));
export const addFloors = (id: string, input: { from: number; to: number; layouts: FlatLayout[] }) => call(url(id, "/floors"), "POST", input);
export const addFloor = (id: string, input: FloorChanges & { floorNumber: number }) => call(url(id, "/floors"), "POST", input);
export const setUpFloors = (id: string, input: { hasBasement: boolean; hasGroundFloor: boolean; upperFloors: number; description?: string }) => call(url(id, "/floors"), "PUT", input);
export const updateFloor = (id: string, floorId: string, changes: FloorChanges) => call(url(id, "/floors"), "PATCH", { ...changes, floorId });
export const addFlat = (id: string, floorId: string, unit: UnitChanges) => call(url(id, "/units"), "POST", { floorId, unit });
export const deleteFloor = (id: string, floorId: string) => call(url(id, `/floors?floorId=${floorId}`), "DELETE");
export const addFlats = (id: string, floorId: string, layouts: FlatLayout[]) => call(url(id, "/units"), "POST", { floorId, layouts });
export const updateFlats = (id: string, unitIds: string[], changes: UnitChanges) => call(url(id, "/units"), "PATCH", { unitIds, changes });
export const deleteFlats = (id: string, unitIds: string[]) => call(url(id, "/units"), "DELETE", { unitIds });

// Links a buyer's customer login to a flat; the same calls the Xsite app makes
export const linkCustomer = async (input: { buildingId: string; unitId: string; firstName: string; lastName: string; phoneNumber: string; email: string }) => {
  await apiRequest("/api/customer/assign", { method: "POST", body: input });
  return fetchBuilding(input.buildingId);
};
export const unlinkCustomer = async (buildingId: string, unitId: string) => {
  await apiRequest(`/api/customer/assign?buildingId=${buildingId}&unitId=${unitId}`, { method: "DELETE" });
  return fetchBuilding(buildingId);
};

export interface WhatsAppStatus {
  enabled: boolean;
  connected?: boolean;
  error?: string;
  sentToday?: number;
  dailyCap?: number;
  windowStart?: string;
  windowEnd?: string;
  /** The number people write to */
  number?: string | null;
  /** WA Hub can receive messages and pass them to the lead chat */
  repliesReady?: boolean;
}
export interface KnownPerson {
  name: string;
  phone: string;
  group: "lead" | "buyer";
  detail: string;
}
export interface SendProgress {
  id: string;
  status: "running" | "paused" | "done" | "cancelled";
  total: number;
  recipients: { phone: string; name?: string; status: string; error?: string }[];
}

export const fetchWhatsAppStatus = () => call<WhatsAppStatus>("/api/portal/whatsapp/status");
export const fetchKnownPeople = () => call<KnownPerson[]>("/api/portal/whatsapp/recipients");
export const sendFlats = (input: {
  requestId: string;
  buildingId: string;
  unitIds: string[];
  message: string;
  imageUrl: string | null;
  recipients: { name?: string; phone: string }[];
}) => call<{ id: string; total: number; duplicate?: boolean }>("/api/portal/whatsapp/send", "POST", input);
export const fetchSendProgress = (id: string) => call<SendProgress>(`/api/portal/whatsapp/sends/${id}`);
