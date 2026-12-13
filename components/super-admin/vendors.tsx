"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { AlertTriangle, Ban, CheckCircle2, Loader2, LogOut, RefreshCw, RotateCcw, Search, Store } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Textarea } from "@/components/ui/textarea"

// Super-admin Vendors page (Xsite-Vendor-Plan.md step 7). Vendors go live without
// review (plan D2), so this is where they are watched: most-reported first, with
// Suspend / Reactivate. Signs in with the super-admin login (a 24-hour token kept
// in this browser tab's sessionStorage) since there is no other super-admin panel.

type Status = "setup" | "active" | "suspended"

interface VendorRow {
  _id: string
  shopName: string
  ownerName: string
  email: string
  phone: string
  gstin: string | null
  city: string
  state: string
  status: Status
  createdAt: string
  liveAt: string | null
  suspendedAt: string | null
  suspendedReason: string | null
  ratingAvg: number
  ratingCount: number
  reportCount: number
  /** Hidden from builders after 3 reports until cleared or suspended (step 25) */
  reportHold?: boolean
  orderCount: number | null
}

interface ListResult {
  vendors: VendorRow[]
  total: number
  page: number
  limit: number
  counts: Record<Status, number>
}

const TOKEN_KEY = "xsite.superAdminToken"
const PAGE_SIZE = 50

const STATUS_TABS: { key: "all" | Status; label: string }[] = [
  { key: "all", label: "All" },
  { key: "active", label: "Live" },
  { key: "setup", label: "Not live yet" },
  { key: "suspended", label: "Suspended" },
]

const formatDate = (value: string | null) =>
  value ? new Date(value).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" }) : "—"

const readToken = (): string | null => {
  try {
    const raw = sessionStorage.getItem(TOKEN_KEY)
    if (!raw) return null
    const { token, expiresAt } = JSON.parse(raw) as { token: string; expiresAt: number }
    return token && expiresAt > Date.now() ? token : null
  } catch {
    return null
  }
}

const saveToken = (token: string, expiresInSec: number) => {
  try {
    sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ token, expiresAt: Date.now() + expiresInSec * 1000 }))
  } catch {
    /* private mode: the token lives only in memory for this visit */
  }
}

const clearToken = () => {
  try {
    sessionStorage.removeItem(TOKEN_KEY)
  } catch {
    /* ignore */
  }
}

function StatusBadge({ status }: { status: Status }) {
  if (status === "active")
    return <Badge className="border-transparent bg-emerald-100 text-emerald-800 hover:bg-emerald-100">Live</Badge>
  if (status === "suspended") return <Badge variant="destructive">Suspended</Badge>
  return <Badge className="border-transparent bg-amber-100 text-amber-800 hover:bg-amber-100">Not live yet</Badge>
}

function SignIn({ onSignedIn }: { onSignedIn: (token: string) => void }) {
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError("")
    try {
      const res = await fetch("/api/super-admin/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      })
      const body = await res.json().catch(() => ({}))
      if (!res.ok || !body?.data?.token) {
        setError(body?.message || "Couldn't sign in")
        return
      }
      saveToken(body.data.token, body.data.expiresIn ?? 24 * 60 * 60)
      onSignedIn(body.data.token)
    } catch {
      setError("No connection. Check your internet and try again.")
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-50 p-6">
      <Card className="w-full max-w-sm">
        <CardContent className="space-y-5 p-6">
          <div className="space-y-1">
            <h1 className="text-2xl font-semibold text-slate-900">Super-admin</h1>
            <p className="text-sm text-slate-600">Sign in to manage vendors.</p>
          </div>
          <form className="space-y-4" onSubmit={submit}>
            <div className="space-y-2">
              <Label htmlFor="sa-email">Email</Label>
              <Input id="sa-email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </div>
            <div className="space-y-2">
              <Label htmlFor="sa-password">Password</Label>
              <Input
                id="sa-password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            {error && (
              <p role="alert" className="text-sm text-red-600">
                {error}
              </p>
            )}
            <Button type="submit" className="w-full" disabled={busy}>
              {busy && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              Sign in
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  )
}

export default function VendorsAdmin() {
  const [token, setToken] = useState<string | null>(null)
  const [ready, setReady] = useState(false)

  const [status, setStatus] = useState<"all" | Status>("all")
  const [search, setSearch] = useState("")
  const [query, setQuery] = useState("")
  const [city, setCity] = useState("")
  const [cityQuery, setCityQuery] = useState("")
  const [page, setPage] = useState(1)

  const [data, setData] = useState<ListResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState("")

  const [target, setTarget] = useState<{ vendor: VendorRow; action: "suspend" | "reactivate" | "clear_reports" } | null>(null)
  const [reason, setReason] = useState("")
  const [actionError, setActionError] = useState("")
  const [acting, setActing] = useState(false)
  const [notice, setNotice] = useState("")

  // sessionStorage is only readable in the browser
  useEffect(() => {
    setToken(readToken())
    setReady(true)
  }, [])

  // Wait for typing to pause before searching
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(search.trim())
      setCityQuery(city.trim())
      setPage(1)
    }, 350)
    return () => clearTimeout(t)
  }, [search, city])

  const signOut = useCallback(() => {
    clearToken()
    setToken(null)
    setData(null)
  }, [])

  const load = useCallback(async () => {
    if (!token) return
    setLoading(true)
    setLoadError("")
    try {
      const params = new URLSearchParams({ page: String(page), limit: String(PAGE_SIZE) })
      if (status !== "all") params.set("status", status)
      if (query) params.set("q", query)
      if (cityQuery) params.set("city", cityQuery)
      const res = await fetch(`/api/super-admin/vendors?${params}`, { headers: { authorization: `Bearer ${token}` } })
      if (res.status === 401 || res.status === 403) {
        signOut()
        return
      }
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setLoadError(body?.message || "Couldn't load vendors")
        return
      }
      setData(body.data)
    } catch {
      setLoadError("No connection. Check your internet and try again.")
    } finally {
      setLoading(false)
    }
  }, [token, page, status, query, cityQuery, signOut])

  useEffect(() => {
    load()
  }, [load])

  const openAction = (vendor: VendorRow, action: "suspend" | "reactivate" | "clear_reports") => {
    setTarget({ vendor, action })
    setReason("")
    setActionError("")
  }

  const runAction = async () => {
    if (!target || !token) return
    if (target.action === "suspend" && reason.trim().length < 3) {
      setActionError("Give a reason. The vendor sees it in the email and when they try to log in.")
      return
    }
    setActing(true)
    setActionError("")
    try {
      const res = await fetch(`/api/super-admin/vendors/${target.vendor._id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ action: target.action, reason: reason.trim() || undefined }),
      })
      if (res.status === 401) {
        signOut()
        return
      }
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setActionError(body?.message || "Couldn't update the vendor")
        return
      }
      setNotice(`${target.vendor.shopName}: ${body.message}`)
      setTarget(null)
      load()
    } catch {
      setActionError("No connection. Check your internet and try again.")
    } finally {
      setActing(false)
    }
  }

  const totalPages = data ? Math.max(1, Math.ceil(data.total / data.limit)) : 1
  const allCount = useMemo(
    () => (data ? data.counts.active + data.counts.setup + data.counts.suspended : 0),
    [data]
  )

  if (!ready) return null
  if (!token) return <SignIn onSignedIn={setToken} />

  return (
    <div className="min-h-screen bg-slate-50 p-4 sm:p-6">
      <div className="mx-auto max-w-7xl space-y-5">
        {/* Header */}
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-900 text-white">
              <Store className="h-5 w-5" aria-hidden />
            </div>
            <div>
              <h1 className="text-2xl font-semibold text-slate-900">Vendors</h1>
              <p className="text-sm text-slate-600">Shops go live on their own. Check new ones and suspend any that look wrong.</p>
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => load()} disabled={loading}>
              <RefreshCw className={`mr-2 h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden />
              Refresh
            </Button>
            <Button variant="ghost" onClick={signOut}>
              <LogOut className="mr-2 h-4 w-4" aria-hidden />
              Sign out
            </Button>
          </div>
        </div>

        {notice && (
          <div role="status" className="flex items-start justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
            <span className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden />
              {notice}
            </span>
            <button className="text-emerald-800 underline" onClick={() => setNotice("")}>
              Dismiss
            </button>
          </div>
        )}

        {/* Filters */}
        <Card>
          <CardContent className="flex flex-col gap-3 p-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="flex flex-wrap gap-2" role="tablist" aria-label="Filter by status">
              {STATUS_TABS.map((tab) => {
                const count = !data ? null : tab.key === "all" ? allCount : data.counts[tab.key]
                const selected = status === tab.key
                return (
                  <button
                    key={tab.key}
                    role="tab"
                    aria-selected={selected}
                    onClick={() => {
                      setStatus(tab.key)
                      setPage(1)
                    }}
                    className={`rounded-full border px-3 py-1.5 text-sm font-medium transition-colors ${
                      selected ? "border-slate-900 bg-slate-900 text-white" : "border-slate-200 bg-white text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    {tab.label}
                    {count !== null && <span className={`ml-1.5 ${selected ? "text-slate-300" : "text-slate-500"}`}>{count}</span>}
                  </button>
                )
              })}
            </div>
            <div className="flex flex-col gap-2 sm:flex-row">
              <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
                <Input
                  aria-label="Search vendors"
                  placeholder="Shop, owner, email, phone, GSTIN"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  className="pl-9 sm:w-72"
                />
              </div>
              <Input aria-label="City" placeholder="City" value={city} onChange={(e) => setCity(e.target.value)} className="sm:w-40" />
            </div>
          </CardContent>
        </Card>

        {/* Table */}
        <Card>
          <CardContent className="p-0">
            {loadError ? (
              <div className="p-8 text-center text-sm text-red-600">{loadError}</div>
            ) : !data && loading ? (
              <div className="flex items-center justify-center gap-2 p-10 text-sm text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> Loading vendors…
              </div>
            ) : data && data.vendors.length === 0 ? (
              <div className="p-10 text-center text-sm text-slate-500">No vendors match these filters.</div>
            ) : (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Shop</TableHead>
                      <TableHead>Contact</TableHead>
                      <TableHead>GSTIN</TableHead>
                      <TableHead>City</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Signed up</TableHead>
                      <TableHead>Went live</TableHead>
                      <TableHead className="text-right">Orders</TableHead>
                      <TableHead className="text-right">Rating</TableHead>
                      <TableHead className="text-right">Reports</TableHead>
                      <TableHead className="text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {data?.vendors.map((v) => (
                      <TableRow key={v._id} className={v.reportCount > 0 ? "bg-red-50/50" : undefined}>
                        <TableCell>
                          <div className="font-medium text-slate-900">{v.shopName}</div>
                          <div className="text-xs text-slate-500">{v.ownerName}</div>
                          {v.status === "suspended" && v.suspendedReason && (
                            <div className="mt-1 max-w-xs text-xs text-red-700">Suspended: {v.suspendedReason}</div>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="text-sm">{v.email}</div>
                          <div className="text-xs text-slate-500">{v.phone}</div>
                        </TableCell>
                        <TableCell className="font-mono text-xs">{v.gstin ?? <span className="text-slate-400">Not added</span>}</TableCell>
                        <TableCell>
                          <div className="text-sm">{v.city}</div>
                          <div className="text-xs text-slate-500">{v.state}</div>
                        </TableCell>
                        <TableCell>
                          <StatusBadge status={v.status} />
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-sm">{formatDate(v.createdAt)}</TableCell>
                        <TableCell className="whitespace-nowrap text-sm">{formatDate(v.liveAt)}</TableCell>
                        <TableCell className="text-right text-sm text-slate-500" title="Orders arrive with the ordering phase">
                          {v.orderCount ?? "—"}
                        </TableCell>
                        <TableCell className="text-right text-sm">
                          {v.ratingCount > 0 ? `${v.ratingAvg.toFixed(1)} (${v.ratingCount})` : "—"}
                        </TableCell>
                        <TableCell className="text-right">
                          {v.reportCount > 0 ? (
                            <div className="flex flex-col items-end gap-1">
                              <span className="inline-flex items-center gap-1 font-semibold text-red-700">
                                <AlertTriangle className="h-3.5 w-3.5" aria-hidden />
                                {v.reportCount}
                              </span>
                              {v.reportHold && <Badge variant="destructive">Hidden from builders</Badge>}
                            </div>
                          ) : (
                            <span className="text-sm text-slate-400">0</span>
                          )}
                        </TableCell>
                        <TableCell className="text-right space-x-2 whitespace-nowrap">
                          {v.reportHold && v.status !== "suspended" && (
                            <Button size="sm" variant="outline" onClick={() => openAction(v, "clear_reports")}>
                              Clear reports
                            </Button>
                          )}
                          {v.status === "suspended" ? (
                            <Button size="sm" variant="outline" onClick={() => openAction(v, "reactivate")}>
                              <RotateCcw className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                              Reactivate
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              className="border-red-200 text-red-700 hover:bg-red-50 hover:text-red-800"
                              onClick={() => openAction(v, "suspend")}
                            >
                              <Ban className="mr-1.5 h-3.5 w-3.5" aria-hidden />
                              Suspend
                            </Button>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Paging */}
        {data && data.total > data.limit && (
          <div className="flex items-center justify-between text-sm text-slate-600">
            <span>
              Page {data.page} of {totalPages} · {data.total} vendors
            </span>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" disabled={page <= 1 || loading} onClick={() => setPage((p) => p - 1)}>
                Previous
              </Button>
              <Button variant="outline" size="sm" disabled={page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>
                Next
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Suspend / Reactivate */}
      <Dialog open={!!target} onOpenChange={(open) => !open && !acting && setTarget(null)}>
        <DialogContent>
          {target && (
            <>
              <DialogHeader>
                <DialogTitle>
                  {target.action === "suspend"
                    ? `Suspend ${target.vendor.shopName}?`
                    : target.action === "clear_reports"
                      ? `Clear reports for ${target.vendor.shopName}?`
                      : `Reactivate ${target.vendor.shopName}?`}
                </DialogTitle>
                <DialogDescription>
                  {target.action === "suspend"
                    ? "The shop disappears for builders at once. The vendor is signed out, can't log in, and is emailed the reason below."
                    : target.action === "clear_reports"
                      ? "Use this when you've checked the reports and they don't hold up. The shop shows to builders again, and only new reports count toward hiding it next time."
                      : "The vendor can log in again. The shop goes live straight away if its GSTIN is still valid. The vendor is emailed."}
                </DialogDescription>
              </DialogHeader>
              {target.action === "suspend" && (
                <div className="space-y-2">
                  <Label htmlFor="suspend-reason">Reason (the vendor sees this)</Label>
                  <Textarea
                    id="suspend-reason"
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value)
                      setActionError("")
                    }}
                    maxLength={500}
                    rows={3}
                    placeholder="e.g. Listed products it does not sell"
                  />
                </div>
              )}
              {actionError && (
                <p role="alert" className="text-sm text-red-600">
                  {actionError}
                </p>
              )}
              <DialogFooter>
                <Button variant="outline" onClick={() => setTarget(null)} disabled={acting}>
                  Cancel
                </Button>
                <Button variant={target.action === "suspend" ? "destructive" : "default"} onClick={runAction} disabled={acting}>
                  {acting && <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden />}
                  {target.action === "suspend" ? "Suspend vendor" : target.action === "clear_reports" ? "Clear reports" : "Reactivate vendor"}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
