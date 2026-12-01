"use client";

import { useEffect, useState } from "react";
import { api } from "../../../lib/adminApi";
import { useAccess } from "../../../components/admin/AdminAccess";
import { Notice } from "../../../components/admin/ui";
import BarcodePanel from "../../../components/admin/inventory/BarcodePanel";
import HistoryPanel from "../../../components/admin/inventory/HistoryPanel";
import StockPanel from "../../../components/admin/inventory/StockPanel";
import ScanSession from "../../../components/admin/inventory/ScanSession";
import ReceivePo from "../../../components/admin/inventory/ReceivePo";
import OrderQueue from "../../../components/admin/inventory/OrderQueue";
import WarehousePanel from "../../../components/admin/inventory/WarehousePanel";
import InsideSalesComingSoon from "../../../components/admin/inventory/InsideSalesComingSoon";
import AlternativesSetup from "../../../components/admin/inventory/AlternativesSetup";

const ANY = ["inventory.receive", "inventory.ship", "inventory.barcodes", "inventory.adjust"];
const TABS = [
  { key: "receive", label: "Receive (scan in)", perms: ["inventory.receive"] },
  { key: "ship", label: "Pick & ship", perms: ["inventory.ship"] },
  { key: "stock", label: "Stock", perms: ANY },
  { key: "warehouses", label: "Warehouses", perms: ANY },
  { key: "barcodes", label: "Barcodes & labels", perms: ["inventory.barcodes"] },
  { key: "alternatives", label: "Alternatives", perms: ["inventory.adjust"] },
  { key: "history", label: "History", perms: ANY },
];

export default function InventoryPage() {
  const { can } = useAccess();
  const tabs = TABS.filter((t) => can(...t.perms));
  const [tab, setTab] = useState("");
  const [shipMode, setShipMode] = useState<"queue" | "inside">("queue");
  // Sales is always what you land on when Pick & ship is opened, even if you left it on Inside sales.
  useEffect(() => {
    if (tab === "ship") setShipMode("queue");
  }, [tab]);
  const [receiveMode, setReceiveMode] = useState<"po" | "free">("po");
  // Orders with a red flag (short pick / oversold), shown on the Ship tab so they can't be missed.
  const [flagged, setFlagged] = useState(0);
  const canShip = can("inventory.ship");
  // Orders waiting for a fulfillment decision (drop ship or our own stock): the red badge, checked even from other tabs.
  const [urgent, setUrgent] = useState(0);
  useEffect(() => {
    if (!canShip) return;
    const load = () =>
      api<{ count: number }>("/inventory/fulfillment/urgent-count")
        .then((r) => setUrgent(r.count))
        .catch(() => {});
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [canShip, tab]);
  useEffect(() => {
    if (!canShip) return;
    const load = () =>
      api<{ attention_count: number }>("/inventory/orders/to-ship")
        .then((r) => setFlagged(r.attention_count))
        .catch(() => {});
    load();
    const t = setInterval(load, 60000);
    return () => clearInterval(t);
  }, [canShip, tab]);

  // Open on ?tab=... if given, otherwise the first tab this person may use.
  useEffect(() => {
    const want = new URLSearchParams(window.location.search).get("tab");
    // Pick & ship is the default; anyone without access to it gets their first tab.
    setTab(tabs.find((t) => t.key === want)?.key ?? tabs.find((t) => t.key === "ship")?.key ?? tabs[0]?.key ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs.map((t) => t.key).join(",")]);

  function pick(key: string) {
    setTab(key);
    window.history.replaceState(null, "", `/admin/inventory?tab=${key}`);
  }

  if (tabs.length === 0) return <Notice kind="error">Your account doesn’t have access to inventory.</Notice>;

  // Every allowed tab stays mounted (just hidden), so a half-finished scan list isn't lost by switching tabs.
  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-semibold">Inventory</h1>
      <div className="flex gap-1 overflow-x-auto border-b border-gray-200">
        {tabs.map((t) => (
          <button
            key={t.key}
            onClick={() => pick(t.key)}
            className={`whitespace-nowrap px-4 py-2 text-sm font-medium ${
              tab === t.key ? "border-b-2 border-black text-black" : "text-gray-500 hover:text-black"
            }`}
          >
            {t.label}
            {t.key === "ship" && urgent > 0 && (
              <span className="ml-2 rounded-full bg-red-600 px-2 py-0.5 text-xs font-bold text-white">{urgent} URGENT</span>
            )}
            {t.key === "ship" && flagged > 0 && (
              <span className="ml-2 rounded-full bg-red-600 px-2 py-0.5 text-xs font-semibold text-white">
                {flagged} need attention
              </span>
            )}
          </button>
        ))}
      </div>

      {can("inventory.receive") && (
        <div className={tab === "receive" ? "space-y-4" : "hidden"}>
          <div className="inline-flex overflow-hidden rounded border border-gray-300 text-sm">
            <button
              className={`px-4 py-2 ${receiveMode === "po" ? "bg-black text-white" : "bg-white text-gray-700"}`}
              onClick={() => setReceiveMode("po")}
            >
              Receive a purchase order
            </button>
            <button
              className={`px-4 py-2 ${receiveMode === "free" ? "bg-black text-white" : "bg-white text-gray-700"}`}
              onClick={() => setReceiveMode("free")}
            >
              Scan in without a PO
            </button>
          </div>
          <div className={receiveMode === "po" ? "" : "hidden"}>
            <ReceivePo active={tab === "receive" && receiveMode === "po"} />
          </div>
          <div className={receiveMode === "free" ? "" : "hidden"}>
            <ScanSession mode="receive" active={tab === "receive" && receiveMode === "free"} />
          </div>
        </div>
      )}

      {can("inventory.ship") && (
        <div className={tab === "ship" ? "space-y-4" : "hidden"}>
          <div className="inline-flex overflow-hidden rounded border border-gray-300 text-sm">
            <button
              className={`px-4 py-2 ${shipMode === "queue" ? "bg-black text-white" : "bg-white text-gray-700"}`}
              onClick={() => setShipMode("queue")}
            >
              Online sales
              {urgent > 0 && <span className="ml-2 rounded-full bg-red-600 px-2 py-0.5 text-xs font-bold text-white">{urgent} URGENT</span>}
            </button>
            <button
              className={`px-4 py-2 ${shipMode === "inside" ? "bg-black text-white" : "bg-white text-gray-700"}`}
              onClick={() => setShipMode("inside")}
            >
              Inside sales
            </button>
          </div>
          <div className={shipMode === "queue" ? "" : "hidden"}>
            <OrderQueue active={tab === "ship" && shipMode === "queue"} />
          </div>
          <div className={shipMode === "inside" ? "" : "hidden"}>
            <InsideSalesComingSoon />
          </div>
        </div>
      )}

      <div className={tab === "stock" ? "" : "hidden"}>
        <StockPanel active={tab === "stock"} />
      </div>

      <div className={tab === "warehouses" ? "" : "hidden"}>
        <WarehousePanel active={tab === "warehouses"} canRename={can("inventory.adjust")} />
      </div>

      {can("inventory.barcodes") && (
        <div className={tab === "barcodes" ? "" : "hidden"}>
          <BarcodePanel canEdit active={tab === "barcodes"} />
        </div>
      )}

      {can("inventory.adjust") && (
        <div className={tab === "alternatives" ? "" : "hidden"}>
          <AlternativesSetup />
        </div>
      )}

      <div className={tab === "history" ? "" : "hidden"}>
        <HistoryPanel active={tab === "history"} />
      </div>
    </div>
  );
}
