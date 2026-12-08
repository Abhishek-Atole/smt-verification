import { format } from "date-fns";
import { useLocation } from "wouter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Copy,
  Download,
  Edit2,
  Eye,
  Lock,
  MoreVertical,
  PauseCircle,
  Trash2,
  Unlock,
  Upload,
} from "lucide-react";

interface BomCardProps {
  bom: any;
  onDelete: (bom: any) => void;
  onSetStatus?: (bom: any, status: "active" | "locked" | "hold") => void;
  onReimport?: (bom: any) => void;
  onDuplicate?: (bom: any) => void;
}

export function BomCard({ bom, onDelete, onSetStatus, onReimport, onDuplicate }: BomCardProps) {
  const [, setLocation] = useLocation();

  const statusKey = typeof bom.status === "string" ? bom.status.toUpperCase() : "ACTIVE";
  const statusLabel =
    statusKey === "ACTIVE" ? "Active" : statusKey === "LOCKED" ? "Locked" : statusKey === "HOLD" ? "Hold" : statusKey;
  const statusClass =
    statusKey === "ACTIVE"
      ? "bg-[#E7F6EC] text-[#16794C]"
      : statusKey === "LOCKED"
        ? "bg-[#FEE4E2] text-[#B42318]"
        : statusKey === "HOLD"
          ? "bg-[#FFF4E5] text-[#B8860B]"
          : "bg-accent text-accent-foreground";

  const statItems = [
    { label: "Items", value: bom.itemCount || 0 },
    { label: "Makes", value: bom.makesCount || 0 },
    { label: "Suppliers", value: bom.suppliersCount || 0 },
  ];

  const metadata = [
    { label: "Product", value: bom.product || "—" },
    { label: "Customer", value: bom.customer || "—" },
    { label: "Version", value: bom.version || "—" },
    {
      label: "Created",
      value: bom.createdAt ? format(new Date(bom.createdAt), "MMM dd, yyyy") : "—",
    },
  ];

  const openBom = (mode: "view" | "edit") => setLocation(`/bom/${bom.id}?mode=${mode}`);

  return (
    <Card className="flex h-full flex-col gap-4 p-5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex flex-wrap gap-1.5">
          <Badge variant="secondary" className={statusClass}>
            {statusLabel}
          </Badge>
          <Badge variant="secondary" className="bg-accent text-accent-foreground">
            Rev {bom.revisionLabel || "Original"}
          </Badge>
          {bom.isLatest && (
            <Badge variant="secondary" className="bg-[#E7F6EC] text-[#16794C]">
              Latest
            </Badge>
          )}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="shrink-0 rounded-lg">
              <MoreVertical className="h-4 w-4" />
              <span className="sr-only">More actions for {bom.name}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            <DropdownMenuItem onClick={() => openBom("view")}>
              <Eye className="mr-2 h-4 w-4" /> View Details
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => openBom("edit")}>
              <Edit2 className="mr-2 h-4 w-4" /> Edit BOM
            </DropdownMenuItem>
            {/* Same-origin navigation: the smt_token cookie rides along, and the
                attachment response downloads without leaving the page. */}
            <DropdownMenuItem
              onClick={() => {
                window.location.href = `/api/bom/${bom.id}/export?format=xlsx`;
              }}
            >
              <Download className="mr-2 h-4 w-4" /> Download XLSX
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={() => {
                window.location.href = `/api/bom/${bom.id}/export?format=csv`;
              }}
            >
              <Download className="mr-2 h-4 w-4" /> Download CSV
            </DropdownMenuItem>
            {onReimport && (
              <DropdownMenuItem onClick={() => onReimport(bom)}>
                <Upload className="mr-2 h-4 w-4" /> Re-import BOM
              </DropdownMenuItem>
            )}
            {onDuplicate && (
              <DropdownMenuItem onClick={() => onDuplicate(bom)}>
                <Copy className="mr-2 h-4 w-4" /> Duplicate BOM
              </DropdownMenuItem>
            )}
            {onSetStatus && (
              <>
                <DropdownMenuSeparator />
                {statusKey === "ACTIVE" ? (
                  <>
                    <DropdownMenuItem onClick={() => onSetStatus(bom, "locked")}>
                      <Lock className="mr-2 h-4 w-4" /> Lock revision
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => onSetStatus(bom, "hold")}>
                      <PauseCircle className="mr-2 h-4 w-4" /> Put on hold
                    </DropdownMenuItem>
                  </>
                ) : (
                  <DropdownMenuItem onClick={() => onSetStatus(bom, "active")}>
                    <Unlock className="mr-2 h-4 w-4" /> Release revision
                  </DropdownMenuItem>
                )}
              </>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => onDelete(bom)}
              className="text-destructive focus:text-destructive"
            >
              <Trash2 className="mr-2 h-4 w-4" /> Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <div>
        <h3 className="break-words text-base font-semibold leading-tight text-foreground">{bom.name}</h3>
        <p
          className={cn(
            "mt-1 text-[13px] leading-snug text-muted-foreground",
            !bom.description && "italic",
          )}
        >
          {bom.description || "No description provided."}
        </p>
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-3">
        {metadata.map((item) => (
          <div key={item.label} className="min-w-0">
            <dt className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
              {item.label}
            </dt>
            <dd className="mt-0.5 break-words text-sm text-foreground" title={item.value}>
              {item.value}
            </dd>
          </div>
        ))}
      </dl>

      <div className="grid grid-cols-3 overflow-hidden rounded-[10px] border border-border bg-[#F8FAFC]">
        {statItems.map((item, index) => (
          <div
            key={item.label}
            className={cn("px-2 py-2.5 text-center", index > 0 && "border-l border-border")}
          >
            <b className="block font-mono text-xl font-medium text-foreground">{item.value}</b>
            <span className="text-[11px] uppercase tracking-[0.08em] text-muted-foreground">
              {item.label}
            </span>
          </div>
        ))}
      </div>

      <div className="mt-auto flex flex-wrap gap-2">
        <Button
          variant="outline"
          size="lg"
          className="flex-1 basis-[120px] px-3"
          onClick={() => openBom("view")}
        >
          <Eye className="h-4 w-4" /> View details
        </Button>
        <Button size="lg" className="flex-1 basis-[120px] px-3" onClick={() => openBom("edit")}>
          <Edit2 className="h-4 w-4" /> Edit BOM
        </Button>
      </div>
    </Card>
  );
}
