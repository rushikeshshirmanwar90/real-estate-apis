"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams } from "next/navigation";
import { ChevronDown, Layers, MessageCircle, MoreHorizontal, Pencil, Plus, Trash2, UserMinus, UserPlus } from "lucide-react";
import { AddFlatsDialog, AddFloorsDialog, BulkEditDialog, FlatDialog, FloorDialog, LinkCustomerDialog, SetUpFloorsDialog } from "@/components/portal/flats/dialogs";
import { FlatStatusBadge, FormDialog } from "@/components/portal/flats/parts";
import { WhatsAppDialog } from "@/components/portal/flats/whatsapp-dialog";
import { Button } from "@/components/portal/button";
import { useBreadcrumb } from "@/components/portal/portal-provider";
import { ProjectLoadState } from "@/components/portal/projects/project-state";
import { EmptyState, Metric, MetricStrip, PageHeader, Panel } from "@/components/portal/ui";
import { successToast } from "@/components/toasts";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { ApiError, errorMessage } from "@/lib/portal/api";
import { deleteFlats, deleteFloor, fetchBuilding, fetchWhatsAppStatus, setUpFloors, unlinkCustomer, type BuildingDetail, type WhatsAppStatus } from "@/lib/portal/flats";
import { UNIT_STATUSES, defaultFloorName, formatPrice, isBasement, missingFloors, unitStatus, type Floor, type Unit, type UnitStatus } from "@/lib/utils/flats";
import { cn } from "@/lib/utils";

type Open =
  | { kind: "setup" | "floor" | "floors" }
  | { kind: "flat" | "flats" | "editFloor" | "deleteFloor"; floor: Floor }
  | { kind: "edit" | "link" | "unlink"; unit: Unit }
  | { kind: "bulk" | "delete" | "whatsapp"; ids: string[] };

export default function BuildingPage() {
  const { id, buildingId } = useParams<{ id: string; buildingId: string }>();
  const [building, setBuilding] = useState<BuildingDetail | null>(null);
  const [error, setError] = useState<{ message: string; notFound: boolean } | null>(null);
  const [whatsapp, setWhatsapp] = useState<WhatsAppStatus>({ enabled: false });
  const [open, setOpen] = useState<Open | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<UnitStatus | "All">("All");
  const [query, setQuery] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  useBreadcrumb(building?.name);

  const filled = useRef(false);
  const load = useCallback(async () => {
    setError(null);
    try {
      let next = await fetchBuilding(buildingId);
      // A building with no floors yet gets them from its slabs, as when the Xsite app opens it.
      // Once per visit, so deleting every floor doesn't bring them straight back.
      if (!filled.current && !next.floors.length && next.slabs) {
        filled.current = true;
        const { hasBasement, hasGroundFloor, slabs } = next;
        next = await setUpFloors(buildingId, { hasBasement, hasGroundFloor, upperFloors: slabs }).catch(() => fetchBuilding(buildingId));
        if (next.floors.length) successToast(`${next.floors.length} floors added from this building's slabs`);
      }
      setBuilding(next);
    } catch (e) {
      setError({ message: errorMessage(e), notFound: e instanceof ApiError && e.status === 404 });
    }
  }, [buildingId]);
  useEffect(() => {
    load();
    fetchWhatsAppStatus().then(setWhatsapp, () => undefined);
  }, [load]);

  const all = useMemo(() => (building?.floors ?? []).flatMap((floor) => floor.units.map((unit) => ({ floor, unit }))), [building]);

  if (!building) return <ProjectLoadState error={error} onRetry={load} />;

  const matches = (u: Unit) =>
    (filter === "All" || unitStatus(u) === filter) &&
    [u.unitNumber, u.type, u.customerInfo?.name, u.customerInfo?.phone].join(" ").toLowerCase().includes(query.trim().toLowerCase());
  const count = (s: UnitStatus) => all.filter((x) => unitStatus(x.unit) === s).length;
  const filtering = filter !== "All" || !!query.trim();
  const available = all.filter((x) => unitStatus(x.unit) === "Available");
  const priced = available.filter((x) => x.unit.price);
  // Only flats on screen count as selected, so a hidden one is never changed by surprise
  const chosen = all.filter((x) => selected.has(x.unit._id) && matches(x.unit)).map((x) => x.unit._id);
  const pick = (ids: string[]) => all.filter((x) => ids.includes(x.unit._id));

  const close = () => {
    setOpen(null);
    setDeleteError(null);
  };
  const saved = (next: BuildingDetail, message: string) => {
    setBuilding(next);
    successToast(message);
  };
  const toggle = (ids: string[], on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      ids.forEach((x) => (on ? next.add(x) : next.delete(x)));
      return next;
    });
  const remove = async (action: () => Promise<BuildingDetail>, message: string) => {
    setDeleting(true);
    setDeleteError(null);
    try {
      saved(await action(), message);
      close();
    } catch (e) {
      setDeleteError(errorMessage(e));
    } finally {
      setDeleting(false);
    }
  };

  const addButton = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant={building.floors.length ? "default" : "outline"}>
          <Plus className="mr-phi-2xs h-3.5 w-3.5" /> Add floors <ChevronDown className="ml-phi-2xs h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={() => setOpen({ kind: "floor" })}>One floor</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => setOpen({ kind: "floors" })}>Several floors with flats</DropdownMenuItem>
        {building.floors.length > 0 && <DropdownMenuItem onSelect={() => setOpen({ kind: "setup" })}>Set up whole building</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
  const dialogProps = { building, onClose: close, onSaved: saved };
  const missing = missingFloors({ hasBasement: false, hasGroundFloor: false, upperFloors: building.slabs }, building.floors.map((f) => f.floorNumber));
  const nameOf = (f: Floor) => f.floorName || defaultFloorName(f.floorNumber);

  return (
    <>
      <PageHeader back={{ href: `/portal/projects/${id}`, label: building.project.name }} title={building.name} description={building.description || undefined} actions={building.floors.length ? addButton : undefined} />

      {building.floors.length === 0 ? (
        <Panel bodyClassName="p-0">
          <EmptyState icon={Layers} title="No floors yet" description="Set up the basement, ground and upper floors in one go, then add the flats."
            action={
              <div className="flex flex-wrap justify-center gap-phi-xs">
                <Button onClick={() => setOpen({ kind: "setup" })}>Set up floors</Button>
                {addButton}
              </div>
            }
          />
        </Panel>
      ) : (
        <div className="space-y-phi-lg">
          <MetricStrip>
            <Metric label="Flats" value={all.length} sub={`${building.floors.length} floor${building.floors.length === 1 ? "" : "s"}`} />
            <Metric label="Available" value={available.length} sub={`${count("Reserved")} reserved`} />
            <Metric label="Booked" value={count("Booked") + count("Sold")} sub={`${count("Sold")} sold`} />
            <Metric label="Unsold value" value={priced.length ? formatPrice(priced.reduce((n, x) => n + x.unit.price!, 0)) : "—"} sub={`${priced.length} of ${available.length} available flats priced`} />
          </MetricStrip>

          {missing.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-phi-xs rounded-phi-card border bg-card px-phi-md py-phi-xs text-phi-callout">
              <span>This building has {building.slabs} slab{building.slabs === 1 ? "" : "s"}, but {missing.length} floor{missing.length === 1 ? " is" : "s are"} missing.</span>
              <Button variant="outline" onClick={() => setOpen({ kind: "setup" })}>Add missing floors</Button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-phi-xs">
            <div className="scroll-thin flex max-w-full overflow-x-auto rounded-md bg-muted p-phi-3xs">
              {(["All", ...UNIT_STATUSES] as const).map((s) => (
                <button key={s} onClick={() => setFilter(s)} aria-pressed={filter === s} className={cn("h-7 whitespace-nowrap rounded px-phi-xs text-phi-callout font-medium", filter === s ? "bg-surface text-foreground shadow-phi-sm" : "text-muted-foreground hover:text-foreground")}>
                  {s} <span className="num text-phi-label text-muted-foreground">{s === "All" ? all.length : count(s)}</span>
                </button>
              ))}
            </div>
            <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search flat, type or buyer" aria-label="Search flats" className="p-field-sm max-w-xs" />
          </div>

          {chosen.length > 0 && (
            <div className="sticky top-[3.2rem] z-20 flex flex-wrap items-center gap-phi-xs rounded-phi-card border bg-card px-phi-md py-phi-xs shadow-phi-md">
              <span className="num mr-auto text-phi-callout font-medium">{chosen.length} selected</span>
              {whatsapp.enabled && (
                <Button onClick={() => setOpen({ kind: "whatsapp", ids: chosen })}>
                  <MessageCircle className="mr-phi-2xs h-3.5 w-3.5" /> Send on WhatsApp
                </Button>
              )}
              <Button variant="outline" onClick={() => setOpen({ kind: "bulk", ids: chosen })}>Change price or status</Button>
              <Button variant="outline" onClick={() => setOpen({ kind: "delete", ids: chosen })}>Delete</Button>
              <Button variant="ghost" onClick={() => setSelected(new Set())}>Clear</Button>
            </div>
          )}

          {filtering && !all.some((x) => matches(x.unit)) && <p className="text-phi-body text-muted-foreground">No flats match.</p>}

          {building.floors.map((floor) => {
            const units = floor.units.filter(matches);
            if (filtering && !units.length) return null;
            const ids = units.map((u) => u._id);
            return (
              <Panel
                key={floor._id}
                title={nameOf(floor)}
                description={[
                  floor.floorType,
                  floor.units.length
                    ? `${floor.units.filter((u) => u.status === "Booked").length} of ${floor.units.length} booked`
                    : floor.totalUnits
                      ? `${floor.totalUnits} planned, none added yet`
                      : "",
                  floor.description,
                ].filter(Boolean).join(" · ")}
                bodyClassName="p-0"
                actions={
                  <>
                    {!isBasement(floor) && (
                      <>
                        <Button variant="outline" onClick={() => setOpen({ kind: "flats", floor })}>Bulk add</Button>
                        <Button variant="outline" onClick={() => setOpen({ kind: "flat", floor })}>
                          <Plus className="mr-phi-2xs h-3.5 w-3.5" /> Add flat
                        </Button>
                      </>
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label={`Actions for ${nameOf(floor)}`}>
                          <MoreHorizontal className="h-4 w-4" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={() => setOpen({ kind: "editFloor", floor })}>
                          <Pencil className="mr-phi-2xs h-4 w-4" /> Edit floor
                        </DropdownMenuItem>
                        <DropdownMenuItem onSelect={() => setOpen({ kind: "deleteFloor", floor })} className="text-danger focus:bg-danger-soft focus:text-danger">
                          <Trash2 className="mr-phi-2xs h-4 w-4" /> Delete floor
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                }
              >
                {units.length === 0 ? (
                  <p className="px-phi-md py-phi-md text-phi-callout text-muted-foreground">No flats on this floor.</p>
                ) : (
                  <div className="scroll-thin overflow-x-auto">
                    <table className="w-full min-w-[720px] table-fixed text-phi-body">
                      <thead className="bg-muted/50">
                        <tr className="border-b text-left text-phi-label text-muted-foreground [&>th]:px-phi-xs [&>th]:py-phi-xs [&>th]:font-medium">
                          <th className="w-10 !pl-phi-md">
                            <input type="checkbox" className="h-4 w-4 accent-primary" aria-label={`Select all flats on ${nameOf(floor)}`} checked={ids.every((x) => selected.has(x))} onChange={(e) => toggle(ids, e.target.checked)} />
                          </th>
                          <th className="w-[14%]">Flat</th>
                          <th className="w-[13%]">Type</th>
                          <th className="w-[15%] text-right">Area</th>
                          <th className="w-[14%] text-right">Price</th>
                          <th className="w-[16%]">Status</th>
                          <th>Buyer</th>
                          <th className="w-12" />
                        </tr>
                      </thead>
                      <tbody>
                        {units.map((u) => (
                          <tr key={u._id} className="border-b last:border-0 [&>td]:px-phi-xs [&>td]:py-phi-xs">
                            <td className="!pl-phi-md">
                              <input type="checkbox" className="h-4 w-4 accent-primary" aria-label={`Select flat ${u.unitNumber}`} checked={selected.has(u._id)} onChange={(e) => toggle([u._id], e.target.checked)} />
                            </td>
                            <td>
                              <button className="num font-medium text-primary hover:underline" onClick={() => setOpen({ kind: "edit", unit: u })}>{u.unitNumber}</button>
                            </td>
                            <td>{u.type}</td>
                            <td className="num text-right">{u.area?.toLocaleString("en-IN")} sq ft</td>
                            <td className="num text-right">{u.price ? formatPrice(u.price) : "—"}</td>
                            <td><FlatStatusBadge status={unitStatus(u)} /></td>
                            <td className="truncate">
                              {u.customerInfo?.name || u.customerInfo?.phone || "—"}
                              {u.customerInfo?.customerId && <span className="block text-phi-label text-success">Linked to customer app</span>}
                            </td>
                            <td>
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <Button variant="ghost" size="icon" aria-label={`Actions for flat ${u.unitNumber}`}>
                                    <MoreHorizontal className="h-4 w-4" />
                                  </Button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem onSelect={() => setOpen({ kind: "edit", unit: u })}>
                                    <Pencil className="mr-phi-2xs h-4 w-4" /> Edit
                                  </DropdownMenuItem>
                                  {whatsapp.enabled && (
                                    <DropdownMenuItem onSelect={() => setOpen({ kind: "whatsapp", ids: [u._id] })}>
                                      <MessageCircle className="mr-phi-2xs h-4 w-4" /> Send on WhatsApp
                                    </DropdownMenuItem>
                                  )}
                                  {u.customerInfo?.customerId ? (
                                    <DropdownMenuItem onSelect={() => setOpen({ kind: "unlink", unit: u })}>
                                      <UserMinus className="mr-phi-2xs h-4 w-4" /> Unlink customer
                                    </DropdownMenuItem>
                                  ) : (
                                    <DropdownMenuItem onSelect={() => setOpen({ kind: "link", unit: u })}>
                                      <UserPlus className="mr-phi-2xs h-4 w-4" /> Link customer
                                    </DropdownMenuItem>
                                  )}
                                  <DropdownMenuItem onSelect={() => setOpen({ kind: "delete", ids: [u._id] })} className="text-danger focus:bg-danger-soft focus:text-danger">
                                    <Trash2 className="mr-phi-2xs h-4 w-4" /> Delete
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </Panel>
            );
          })}
        </div>
      )}

      {open?.kind === "floors" && <AddFloorsDialog {...dialogProps} />}
      {open?.kind === "flats" && <AddFlatsDialog {...dialogProps} floor={open.floor} />}
      {open?.kind === "setup" && <SetUpFloorsDialog {...dialogProps} />}
      {open?.kind === "floor" && <FloorDialog {...dialogProps} />}
      {open?.kind === "editFloor" && <FloorDialog {...dialogProps} floor={open.floor} />}
      {open?.kind === "flat" && <FlatDialog {...dialogProps} floor={open.floor} />}
      {open?.kind === "edit" && <FlatDialog {...dialogProps} unit={open.unit} />}
      {open?.kind === "link" && <LinkCustomerDialog {...dialogProps} unit={open.unit} />}
      {open?.kind === "unlink" && (
        <FormDialog
          open destructive
          onClose={close}
          title={`Unlink ${open.unit.customerInfo?.name || "the buyer"}?`}
          description={`They will no longer see flat ${open.unit.unitNumber} in the app. The flat stays booked with their details.`}
          submitLabel="Unlink"
          busy={deleting}
          error={deleteError}
          onSubmit={() => remove(() => unlinkCustomer(building._id, open.unit._id), "Customer unlinked")}
        />
      )}
      {open?.kind === "bulk" && <BulkEditDialog {...dialogProps} units={pick(open.ids).map((x) => x.unit)} />}
      {open?.kind === "whatsapp" && <WhatsAppDialog building={building} picked={pick(open.ids)} status={whatsapp} onClose={close} />}
      {open?.kind === "delete" && (
        <FormDialog
          open destructive
          onClose={close}
          title={`Delete ${open.ids.length === 1 ? `flat ${pick(open.ids)[0]?.unit.unitNumber ?? ""}` : `${open.ids.length} flats`}?`}
          description="The flat details and photos are removed from this building. This can't be undone."
          submitLabel="Delete"
          busy={deleting}
          error={deleteError}
          onSubmit={() => remove(() => deleteFlats(building._id, open.ids), open.ids.length === 1 ? "Flat deleted" : `${open.ids.length} flats deleted`)}
        />
      )}
      {open?.kind === "deleteFloor" && (
        <FormDialog
          open destructive
          onClose={close}
          title={`Delete ${nameOf(open.floor)}?`}
          description={`This also deletes its ${open.floor.units.length} flat${open.floor.units.length === 1 ? "" : "s"}. This can't be undone.`}
          submitLabel="Delete floor"
          busy={deleting}
          error={deleteError}
          onSubmit={() => remove(() => deleteFloor(building._id, open.floor._id), "Floor deleted")}
        />
      )}
    </>
  );
}
