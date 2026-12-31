"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { Zap, Key, Users, FileText, BookOpen } from "lucide-react";

const EASE = [0.22, 1, 0.36, 1] as const;

/**
 * Quick Actions widget — links to the REAL places where each task is done.
 *
 * The previous version was a demo stub: "Copy API Key" copied a fake
 * `mg_live_demo_key…` string to the clipboard (a live-prefix key that does
 * not exist), and "Send Test OTP" / "Invite User" / "Export Data" popped a
 * "(demo)" toast without doing anything. Every action here now navigates to a
 * real, existing page.
 */

const ACTIONS = [
  { label: "Create API Key", icon: Key, color: "#34d399", href: "/dashboard/api-keys" },
  { label: "Import Contacts", icon: Users, color: "#2dd4bf", href: "/dashboard/contacts" },
  { label: "New Template", icon: FileText, color: "#6ee7b7", href: "/dashboard/templates" },
  { label: "Read the Docs", icon: BookOpen, color: "#14b8a6", href: "/docs" },
];

export function QuickActions() {
  return (
    <div className="rounded-xl border border-border/60 bg-muted/40 p-5 backdrop-blur-xl">
      <div className="mb-4 flex items-center gap-2">
        <Zap className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
        <h3 className="text-sm font-medium text-foreground">Quick Actions</h3>
      </div>

      <div className="grid grid-cols-2 gap-2">
        {ACTIONS.map((action, i) => (
          <motion.div
            key={action.label}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: i * 0.06, duration: 0.3, ease: EASE }}
          >
            <Link
              href={action.href}
              className="flex items-center gap-2 rounded-lg border border-border/60 bg-muted/30 px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:border-emerald-500/30 hover:bg-border/40"
            >
              <action.icon className="h-4 w-4" style={{ color: action.color }} />
              <span className="truncate">{action.label}</span>
            </Link>
          </motion.div>
        ))}
      </div>
    </div>
  );
}
