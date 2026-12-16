// Whether a builder company may order from a shop (see VendorLink): plain
// helpers with no database access, shared by the model, services and tests.
//   none ──request──▶ requested ──accept──▶ connected
//                         │  └──decline──▶ declined ──request again──▶ requested
//                         └──cancel (builder)──▶ none

export type ConnectionStatus = "none" | "requested" | "connected" | "declined";
export const CONNECTION_STATUSES: ConnectionStatus[] = ["none", "requested", "connected", "declined"];

type LinkLike = { status?: ConnectionStatus | null; source?: string | null } | null | undefined;

/**
 * The pair's status. No link at all is "none". A link without a status was
 * usually made before requests existed (the marketplace was open), so it counts
 * as connected. The exception is a link a request made (source "request") that
 * lost its status: an API server started before the status field existed
 * dropped it on save. The shop never accepted that one, so it is still pending.
 */
export const connectionOf = (link: LinkLike): ConnectionStatus => {
  if (!link) return "none";
  if (link.status) return link.status;
  return link.source === "request" ? "requested" : "connected";
};

/** Mongo filter for a request the shop hasn't answered (see connectionOf) */
export const OPEN_REQUEST = {
  $or: [{ status: "requested" }, { source: "request", status: { $exists: false } }],
};

/** Fields connectionOf needs */
export const CONNECTION_FIELDS = "status source";
