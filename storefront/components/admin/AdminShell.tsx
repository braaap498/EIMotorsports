"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, errMsg } from "../../lib/adminApi";
import { clearAlertCache, loadAlertCache, saveAlertCache } from "../../lib/alertCache";
import { getSupabase } from "../../lib/supabase";
import { Notice, btnCls, btn2Cls, inputCls, Field } from "./ui";
import PasswordInput from "./PasswordInput";
import { AdminAccessProvider } from "./AdminAccess";
import { ShellBackProvider } from "./ShellBack";
import DropShipReview from "./DropShipReview";
import AdminMfaGate from "./AdminMfaGate";
import ExpiredPasswordGate from "./ExpiredPasswordGate";
import PasswordExpiryBanner from "./PasswordExpiryBanner";

type Status = "loading" | "signedout" | "forbidden" | "error" | "ok" | "mfa" | "expired";

// `any`: shown to employees who hold at least one of these permissions.
// Items without `any` are for owners and admins only.
const NAV: { href: string; label: string; exact?: boolean; any?: string[]; match?: string[] }[] = [
  { href: "/admin", label: "Dashboard", exact: true, any: ["products.view", "fitment.view"] },
  { href: "/admin/products", label: "Products", any: ["products.view", "fitment.view"] },
  {
    href: "/admin/inventory",
    label: "Inventory",
    any: ["inventory.receive", "inventory.ship", "inventory.barcodes", "inventory.adjust"],
  },
  { href: "/admin/orders", label: "Orders", any: ["inventory.ship", "inventory.purchase"], match: ["/admin/orders", "/admin/purchase-orders"] },
  { href: "/admin/distributors", label: "Distributors", any: ["inventory.purchase"], match: ["/admin/distributors", "/admin/supplier"] },
  { href: "/admin/models", label: "Fitment", match: ["/admin/models", "/admin/fitment"] },
  { href: "/admin/categories", label: "Categories", any: ["products.view"], match: ["/admin/categories", "/admin/part-types"] },
  { href: "/admin/ebay-listings", label: "Sales channels", match: ["/admin/ebay-listings", "/admin/ebay-edit", "/admin/ebay-sales", "/admin/ebay-stores", "/admin/ebay-connect", "/admin/ebay-photos", "/admin/ebay-compat", "/admin/ebay-import", "/admin/merge-link", "/admin/cleanup", "/admin/ebay-new", "/admin/availability", "/admin/ebay-copy", "/admin/ebay-batch", "/admin/dropship", "/admin/ebay-inventory-labels", "/admin/amazon-"] },
  { href: "/admin/analytics", label: "Analytics" },
  { href: "/admin/quickbooks", label: "QuickBooks" },
  { href: "/admin/users", label: "Team" },
  { href: "/admin/about", label: "About page" },
  { href: "/admin/help", label: "Help pages" },
  { href: "/admin/settings", label: "Settings" },
];

type Tab = { href: string; label: string; match?: string[] };

// A tab is lit when the page is its own address or one of the extra addresses it covers.
const tabOn = (t: Tab, path: string) => (t.match ?? [t.href]).some((m) => path.startsWith(m));

// Sub-pages under the Orders button. Each has its own permission.
const ORDER_TABS = [
  { href: "/admin/orders", label: "Customer orders", any: ["inventory.ship"] },
  { href: "/admin/purchase-orders", label: "Purchase orders", any: ["inventory.purchase"] },
];

// Sub-pages shown as tabs under the Fitment button.
const FITMENT_TABS: Tab[] = [
  { href: "/admin/models", label: "Models & years" },
  { href: "/admin/fitment", label: "Types & makes" },
  { href: "/admin/fitment-research", label: "Fitment research" },
];

// Store API: the setup and import pages, shown as a second row of tabs when the Store API tab is open.
// (The old /admin/cleanup and /admin/ebay-new addresses still work and light up the merge-and-link tab.)
const STORE_API_TABS: Tab[] = [
  { href: "/admin/ebay-stores", label: "Stores", match: ["/admin/ebay-stores", "/admin/ebay-connect"] },
  { href: "/admin/ebay-photos", label: "eBay photo import" },
  { href: "/admin/ebay-compat", label: "eBay compatibility import" },
  { href: "/admin/ebay-import", label: "eBay listing import" },
  { href: "/admin/ebay-inventory-labels", label: "eBay inventory labels" },
  { href: "/admin/merge-link", label: "Merge and link products", match: ["/admin/merge-link", "/admin/cleanup", "/admin/ebay-new"] },
];

// New listings: one listing at a time, or a batch of drafts (one per machine) for review. Shown as a second row of
// tabs when the New listings tab is open.
const NEW_LISTING_TABS: Tab[] = [
  { href: "/admin/ebay-copy", label: "Single listings" },
  { href: "/admin/ebay-batch", label: "Batch listings" },
];

// Sub-pages shown as tabs under the eBay button: Listings and Orders on the left, then Store API.
const EBAY_TABS: Tab[] = [
  { href: "/admin/ebay-listings", label: "Listings", match: ["/admin/ebay-listings", "/admin/ebay-edit"] },
  { href: "/admin/ebay-copy", label: "New listings", match: NEW_LISTING_TABS.flatMap((t) => t.match ?? [t.href]) },
  { href: "/admin/ebay-sales", label: "Orders" },
  { href: "/admin/dropship", label: "Drop ship" },
  { href: "/admin/ebay-stores", label: "Store API", match: STORE_API_TABS.flatMap((t) => t.match ?? [t.href]) },
];

// Sales channels: one tab per channel, each with its own sub-pages beneath. Add Amazon (or any other channel) here
// with its own list of tabs, and it shows up next to eBay.
const AMAZON_TABS: Tab[] = [
  { href: "/admin/amazon-listings", label: "Listings" },
  { href: "/admin/amazon-new", label: "New listing" },
  { href: "/admin/amazon-orders", label: "Orders" },
  { href: "/admin/amazon-buybox", label: "Buy Box" },
  { href: "/admin/amazon-analytics", label: "Analytics" },
  { href: "/admin/amazon-stores", label: "Store API" },
];

const CHANNELS: { label: string; href: string; tabs: Tab[] }[] = [
  { label: "eBay", href: "/admin/ebay-listings", tabs: EBAY_TABS },
  { label: "Amazon", href: "/admin/amazon-listings", tabs: AMAZON_TABS },
];

// ---- "Back" link: remembers the admin pages visited in this tab, so a page you opened from a list
// (a product, say) can take you straight back to that list. Clicking the menu starts a fresh trail.
const TRAIL_KEY = "adminTrail";
const MENU_KEY = "adminFromMenu";

function pageName(full: string): string {
  const path = full.split("?")[0].replace(/\/+$/, "");
  const exact = [...NAV, ...EBAY_TABS, ...NEW_LISTING_TABS, ...AMAZON_TABS, ...STORE_API_TABS, ...FITMENT_TABS, ...ORDER_TABS].find((n) => n.href === path);
  if (exact) return exact.label;
  if (/^\/admin\/products\/new$/.test(path)) return "New product";
  if (/^\/admin\/products\/[^/]+$/.test(path)) return "Product";
  const parent = [...NAV, ...EBAY_TABS, ...NEW_LISTING_TABS, ...AMAZON_TABS, ...STORE_API_TABS, ...FITMENT_TABS, ...ORDER_TABS]
    .filter((n) => n.href !== "/admin" && path.startsWith(n.href + "/"))
    .sort((a, b) => b.href.length - a.href.length)[0];
  return parent ? parent.label : "the previous page";
}

function readTrail(): string[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(TRAIL_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function markMenuClick() {
  try {
    sessionStorage.setItem(MENU_KEY, "1");
  } catch {
    /* ignore */
  }
}

function isActive(n: (typeof NAV)[number], pathname: string) {
  if (n.match) return n.match.some((m) => pathname.startsWith(m));
  return n.exact ? pathname === n.href : pathname.startsWith(n.href);
}

// An employee who can only use some pages lands on /admin; send them to the first one they may open.
function Redirect({ to }: { to: string }) {
  const router = useRouter();
  useEffect(() => {
    router.replace(to);
  }, [router, to]);
  return <p className="p-8 text-sm text-gray-500">Loading…</p>;
}

function LoginForm() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [info, setInfo] = useState("");

  async function forgot() {
    setError("");
    setInfo("");
    if (!email.trim()) {
      setError("Type your email above first, then click “Forgot password?”.");
      return;
    }
    const { error } = await getSupabase().auth.resetPasswordForEmail(email.trim(), { redirectTo: window.location.origin });
    if (error) setError(error.message);
    else setInfo("A reset link has been sent to the email associated with this admin account. Open it on this device and choose a new password in the window that appears.");
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const { error } = await getSupabase().auth.signInWithPassword({ email, password });
    if (error) setError(error.message);
    setBusy(false);
  }

  return (
    <div className="mx-auto mt-24 w-full max-w-sm rounded-lg border border-gray-200 bg-white p-6 text-gray-900 shadow-sm">
      <h1 className="mb-4 text-xl font-semibold">Admin sign in</h1>
      <form onSubmit={submit} className="space-y-3">
        <Field label="Email">
          <input className={inputCls} type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </Field>
        <Field label="Password">
          <PasswordInput autoComplete="current-password" value={password} onChange={setPassword} required />
        </Field>
        {error && <Notice kind="error">{error}</Notice>}
        {info && <Notice kind="success">{info}</Notice>}
        <button className={`${btnCls} w-full`} disabled={busy}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        <button type="button" onClick={forgot} className="w-full text-center text-sm text-gray-600 underline">
          Forgot password?
        </button>
      </form>
    </div>
  );
}

export default function AdminShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const [status, setStatus] = useState<Status>("loading");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState("");
  const [permissions, setPermissions] = useState<string[]>([]);
  // How many Dashboard messages of each color there are, shown as badges on the Dashboard menu item (GET /dashboard/alert-counts).
  const [alertCounts, setAlertCounts] = useState<{ critical: number; warning: number; notice: number } | null>(() => loadAlertCache("counts"));
  const [daysLeft, setDaysLeft] = useState<number | null>(null);
  const [problem, setProblem] = useState("");
  const [attempt, setAttempt] = useState(0);
  const router = useRouter();
  const [backTo, setBackTo] = useState<string | null>(null);
  // A distributor's own page already has a "← All distributors" link, so this Back link would be a second copy when you
  // came from that list. It still shows when you came from anywhere else (an order screen, say), naming that page.
  // A product page has its own "Back to products" button, so it only gets this one when you came from somewhere else
  // (an order, a purchase order...). Stepping with the up / down arrows lands on another product page, which is no use
  // as a "back" either, so that case keeps the page's own button too.
  const backPath = (backTo ?? "").split("?")[0].replace(/\/+$/, "");
  const hasOwnBackLink =
    (pathname.startsWith("/admin/distributors/") && backPath === "/admin/distributors") ||
    (pathname.startsWith("/admin/products/") && /^\/admin\/products(\/[^/]+)?$/.test(backPath));

  // Keep the trail of pages visited, and work out where "Back" goes.
  useEffect(() => {
    if (status !== "ok") return;
    try {
      const here = pathname + window.location.search;
      let trail = readTrail();
      if (sessionStorage.getItem(MENU_KEY)) {
        sessionStorage.removeItem(MENU_KEY);
        trail = [here];
      } else if (trail.length >= 2 && trail[trail.length - 2] === here) {
        trail.pop(); // went back (this link or the browser's back button)
      } else if (trail[trail.length - 1] !== here) {
        trail.push(here);
      }
      trail = trail.slice(-30);
      sessionStorage.setItem(TRAIL_KEY, JSON.stringify(trail));
      setBackTo(trail.length >= 2 ? trail[trail.length - 2] : null);
    } catch {
      setBackTo(null);
    }
  }, [pathname, status]);

  useEffect(() => {
    let active = true;
    let sb: ReturnType<typeof getSupabase>;
    try {
      sb = getSupabase();
    } catch (e) {
      // Usually: the NEXT_PUBLIC_SUPABASE_* variables are missing on Vercel.
      setProblem(errMsg(e));
      setStatus("error");
      return;
    }

    async function check(hasSession: boolean, sessionEmail: string) {
      if (!hasSession) {
        clearAlertCache();
        setAlertCounts(null);
        if (active) setStatus("signedout");
        return;
      }
      setEmail(sessionEmail); // shown on the "no admin access" screen, so it is clear which account is signed in
      setProblem("");
      try {
        const me = await api<{ email: string | null; role: string; permissions?: string[]; password_days_left?: number | null }>("/me");
        if (!active) return;
        setEmail(me.email ?? "");
        setRole(me.role);
        setPermissions(me.permissions ?? []);
        setDaysLeft(typeof me.password_days_left === "number" ? me.password_days_left : null);
        if (!["owner", "admin", "staff"].includes(me.role)) setProblem(`This account's role is "${me.role}".`);
        setStatus(["owner", "admin", "staff"].includes(me.role) ? "ok" : "forbidden");
      } catch (e) {
        if (!active) return;
        if (e instanceof ApiError && e.status === 403 && /^MFA required/.test(e.message)) setStatus("mfa");
        else if (e instanceof ApiError && e.status === 403 && /password has expired/.test(e.message)) {
          setProblem(e.message);
          setStatus("expired");
        } else if (e instanceof ApiError && e.status === 403) {
          setProblem(e.message); // the server's own reason (blocked device, network, disabled account...)
          setStatus("forbidden");
        }
        else if (e instanceof ApiError && e.status === 401) setStatus("signedout");
        else {
          setProblem(errMsg(e));
          setStatus("error");
        }
      }
    }

    // Fires once with the current session, then on sign in / sign out / refresh.
    // The check is deferred because supabase-js must not be called from inside
    // this callback.
    const { data } = sb.auth.onAuthStateChange((_event, session) => {
      setTimeout(() => check(!!session, session?.user?.email ?? ""), 0);
    });
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, [attempt]);

  async function signOut() {
    await getSupabase().auth.signOut();
  }

  const isAdmin = role === "admin" || role === "owner";
  const seesAlerts = isAdmin || ["products.view", "inventory.ship", "inventory.purchase"].some((k) => permissions.includes(k));
  useEffect(() => {
    if (status !== "ok" || !seesAlerts) return;
    let live = true;
    const load = async () => {
      try {
        const r = await api<{ critical: number; warning: number; notice: number }>("/dashboard/alert-counts");
        if (live) {
          setAlertCounts(r);
          saveAlertCache("counts", r);
        }
      } catch {
        /* keep the badges that are showing; the Dashboard itself reports a failed load */
      }
    };
    void load();
    const t = setInterval(() => void load(), 5 * 60 * 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [status, seesAlerts, pathname]);
  if (status === "loading") return <p className="p-8 text-sm text-gray-500">Loading…</p>;
  if (status === "signedout") return <LoginForm />;
  if (status === "mfa") return <AdminMfaGate onDone={() => setAttempt((n) => n + 1)} onSignOut={signOut} />;
  if (status === "expired") return <ExpiredPasswordGate onDone={() => setAttempt((n) => n + 1)} onSignOut={signOut} />;

  if (status === "forbidden" || status === "error") {
    return (
      <div className="mx-auto mt-24 w-full max-w-md space-y-4 p-4">
        {status === "forbidden" ? (
          <Notice kind="error">
            This account does not have admin access.
            {email && <span className="mt-1 block">Signed in as <strong>{email}</strong>.</span>}
            {problem && <span className="mt-1 block">Reason: {problem}</span>}
          </Notice>
        ) : (
          <Notice kind="error">The admin could not start: {problem}</Notice>
        )}
        <div className="flex gap-2">
          {status === "error" && (
            <button className={btnCls} onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          )}
          <button className={btn2Cls} onClick={signOut}>
            Sign out
          </button>
        </div>
      </div>
    );
  }

  const navItems = NAV.filter((n) => isAdmin || (n.any ?? []).some((k) => permissions.includes(k)));
  const orderTabs = ORDER_TABS.filter((t) => isAdmin || t.any.some((k) => permissions.includes(k)));
  // An employee whose account has no permissions yet can sign in but sees nothing to do.
  const nothingGranted = !isAdmin && navItems.length === 0;
  // Typing an admin-only address into the browser: say so instead of showing a page full of errors.
  const here = NAV.filter((n) => isActive(n, pathname)).sort(
    (a, b) => b.href.length - a.href.length
  )[0];
  const blocked = !isAdmin && !nothingGranted && !!here && !navItems.includes(here);

  return (
    <AdminAccessProvider role={role} permissions={permissions}>
    <div className="flex min-h-screen flex-col bg-gray-50 text-gray-900 md:flex-row">
      <aside className="border-b border-gray-200 bg-white md:sticky md:top-0 md:flex md:h-screen md:w-56 md:shrink-0 md:flex-col md:self-start md:overflow-y-auto md:border-b-0 md:border-r">
        <div className="px-4 py-4 text-sm font-bold uppercase tracking-wide">E&amp;I Admin</div>
        <nav className="flex gap-1 overflow-x-auto px-2 pb-2 md:flex-col md:pb-0">
          {navItems.map((n) => (n.label === "Orders" && orderTabs[0] ? { ...n, href: orderTabs[0].href } : n)).map((n) => {
            const active = isActive(n, pathname);
            return (
              <Link
                key={n.href}
                href={n.href}
                onClick={markMenuClick}
                className={`whitespace-nowrap rounded px-3 py-2 text-sm font-medium ${
                  active ? "bg-black text-white" : "text-gray-700 hover:bg-gray-100"
                }`}
              >
                {n.label}
                {n.href === "/admin" && alertCounts && (alertCounts.critical > 0 || alertCounts.warning > 0 || alertCounts.notice > 0) && (
                  <span className="ml-2 inline-flex items-center gap-1 align-middle">
                    {alertCounts.critical > 0 && (
                      <span className="min-w-[1.25rem] rounded-full bg-red-600 px-1.5 text-center text-[11px] font-bold leading-5 text-white" title={`${alertCounts.critical} critical message${alertCounts.critical === 1 ? "" : "s"} on the Dashboard`}>
                        {alertCounts.critical}
                      </span>
                    )}
                    {alertCounts.warning > 0 && (
                      <span className="min-w-[1.25rem] rounded-full bg-orange-500 px-1.5 text-center text-[11px] font-bold leading-5 text-white" title={`${alertCounts.warning} warning${alertCounts.warning === 1 ? "" : "s"} on the Dashboard`}>
                        {alertCounts.warning}
                      </span>
                    )}
                    {alertCounts.notice > 0 && (
                      <span className="min-w-[1.25rem] rounded-full bg-yellow-400 px-1.5 text-center text-[11px] font-bold leading-5 text-yellow-950" title={`${alertCounts.notice} notice${alertCounts.notice === 1 ? "" : "s"} on the Dashboard`}>
                        {alertCounts.notice}
                      </span>
                    )}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>
        <div className="hidden px-4 py-4 text-xs text-gray-500 md:mt-auto md:block">
          <div className="mb-2 break-all">{email}</div>
          <Link href="/" className="mr-3 underline">View store</Link>
          <button onClick={signOut} className="underline">Sign out</button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-4 md:p-6">
        <PasswordExpiryBanner daysLeft={daysLeft} onChanged={() => setAttempt((n) => n + 1)} />
        <div className="w-full">
          {blocked && pathname === "/admin" && navItems[0] ? (
            <Redirect to={navItems[0].href} />
          ) : nothingGranted || blocked ? (
            <Notice kind="error">
              {nothingGranted
                ? "Your account is set up, but no permissions have been given to it yet. Ask an admin to turn some on."
                : "Your account doesn't have access to this page."}
            </Notice>
          ) : (
            <>
              {backTo && !hasOwnBackLink && (
                <button
                  type="button"
                  onClick={() => router.back()}
                  className="mb-3 text-sm font-medium text-gray-600 hover:text-black hover:underline"
                >
                  ← Back to {pageName(backTo)}
                </button>
              )}
              {[{ title: "Fitment", tabs: FITMENT_TABS }, { title: "Orders", tabs: orderTabs as Tab[] }].map(
                (g) =>
                  g.tabs.some((t) => tabOn(t, pathname)) && (
                    <div key={g.title}>
                      <h1 className="mb-3 text-2xl font-semibold">{g.title}</h1>
                      <div className="mb-4 flex gap-1 overflow-x-auto border-b border-gray-200">
                        {g.tabs.map((t) => {
                          const on = tabOn(t, pathname);
                          return (
                            <Link
                              key={t.href}
                              href={t.href}
                              onClick={markMenuClick}
                              className={`-mb-px whitespace-nowrap border-b-2 px-4 py-2 text-sm font-medium ${
                                on ? "border-black text-black" : "border-transparent text-gray-500 hover:text-gray-800"
                              }`}
                            >
                              {t.label}
                            </Link>
                          );
                        })}
                      </div>
                    </div>
                  )
              )}
              {CHANNELS.some((c) => c.tabs.some((t) => tabOn(t, pathname))) && (
                <div>
                  <h1 className="mb-3 text-2xl font-semibold">Sales channels</h1>
                  <div className="mb-3 flex gap-1 overflow-x-auto border-b border-gray-200">
                    {CHANNELS.map((c) => {
                      const on = c.tabs.some((t) => tabOn(t, pathname));
                      return (
                        <Link
                          key={c.label}
                          href={c.href}
                          onClick={markMenuClick}
                          className={`-mb-px whitespace-nowrap border-b-2 px-4 py-2 text-sm font-medium ${
                            on ? "border-black text-black" : "border-transparent text-gray-500 hover:text-gray-800"
                          }`}
                        >
                          {c.label}
                        </Link>
                      );
                    })}
                  </div>
                  {CHANNELS.filter((c) => c.tabs.some((t) => tabOn(t, pathname))).map((c) => (
                    <div key={c.label} className="mb-4 flex flex-wrap gap-2">
                      {c.tabs.map((t) => {
                        const on = tabOn(t, pathname);
                        return (
                          <Link
                            key={t.href}
                            href={t.href}
                            onClick={markMenuClick}
                            className={`whitespace-nowrap rounded-full border px-3 py-1 text-sm ${
                              on ? "border-black bg-black text-white" : "border-gray-300 text-gray-600 hover:border-gray-500 hover:text-gray-900"
                            }`}
                          >
                            {t.label}
                          </Link>
                        );
                      })}
                    </div>
                  ))}
                  {NEW_LISTING_TABS.some((t) => tabOn(t, pathname)) && (
                    <div className="mb-4 flex flex-wrap gap-2 border-t border-gray-100 pt-3">
                      {NEW_LISTING_TABS.map((t) => {
                        const on = tabOn(t, pathname);
                        return (
                          <Link
                            key={t.href}
                            href={t.href}
                            onClick={markMenuClick}
                            className={`whitespace-nowrap rounded border px-3 py-1 text-sm ${
                              on ? "border-black bg-gray-900 text-white" : "border-gray-300 text-gray-600 hover:border-gray-500 hover:text-gray-900"
                            }`}
                          >
                            {t.label}
                          </Link>
                        );
                      })}
                    </div>
                  )}
                  {STORE_API_TABS.some((t) => tabOn(t, pathname)) && (
                    <div className="mb-4 flex flex-wrap gap-2 border-t border-gray-100 pt-3">
                      {STORE_API_TABS.map((t) => {
                        const on = tabOn(t, pathname);
                        return (
                          <Link
                            key={t.href}
                            href={t.href}
                            onClick={markMenuClick}
                            className={`whitespace-nowrap rounded border px-3 py-1 text-sm ${
                              on ? "border-black bg-gray-900 text-white" : "border-gray-300 text-gray-600 hover:border-gray-500 hover:text-gray-900"
                            }`}
                          >
                            {t.label}
                          </Link>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
              <ShellBackProvider value={!!backTo && !hasOwnBackLink}>{children}</ShellBackProvider>
              <DropShipReview />
            </>
          )}
        </div>
        <div className="mt-8 text-xs text-gray-500 md:hidden">
          {email} ·{" "}
          <button onClick={signOut} className="underline">Sign out</button>
        </div>
      </main>
    </div>
    </AdminAccessProvider>
  );
}
