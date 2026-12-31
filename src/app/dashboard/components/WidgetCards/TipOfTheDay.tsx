"use client";

import { useState, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Lightbulb } from "lucide-react";
import { useTranslations } from "@/lib/i18n/LocaleProvider";

const EASE = [0.22, 1, 0.36, 1] as const;

const TIP_KEYS = [
  "dashboard.widgets.tips.tip1",
  "dashboard.widgets.tips.tip2",
  "dashboard.widgets.tips.tip3",
  "dashboard.widgets.tips.tip4",
  "dashboard.widgets.tips.tip5",
  "dashboard.widgets.tips.tip6",
  "dashboard.widgets.tips.tip7",
];

/**
 * Tip of the Day — rotates through helpful tips every 10 seconds with a
 * crossfade. A small, practical widget that adds value without clutter.
 */

export function TipOfTheDay() {
  const t = useTranslations();
  const [index, setIndex] = useState(0);

  useEffect(() => {
    const interval = setInterval(() => {
      setIndex((i) => (i + 1) % TIP_KEYS.length);
    }, 10000);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="relative overflow-hidden rounded-xl border border-emerald-500/15 bg-gradient-to-br from-emerald-950/20 to-gray-950/40 p-5 backdrop-blur-xl">
      <div className="mb-3 flex items-center gap-2">
        <motion.div
          animate={{ rotate: [0, 10, -10, 0] }}
          transition={{ duration: 2, repeat: Infinity, repeatDelay: 3 }}
        >
          <Lightbulb className="h-4 w-4 text-amber-400" />
        </motion.div>
        <h3 className="text-sm font-medium text-foreground">{t("dashboard.widgets.tips.title")}</h3>
      </div>

      <div className="relative h-16">
        <AnimatePresence mode="wait">
          <motion.p
            key={index}
            className="absolute inset-0 text-sm leading-relaxed text-muted-foreground"
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.4, ease: EASE }}
          >
            {t(TIP_KEYS[index])}
          </motion.p>
        </AnimatePresence>
      </div>

      {/* Dots */}
      <div className="mt-2 flex gap-1">
        {TIP_KEYS.map((_, i) => (
          <button
            key={i}
            onClick={() => setIndex(i)}
            className={`h-1 rounded-full transition-all ${
              i === index ? "w-6 bg-emerald-400" : "w-1.5 bg-gray-700 hover:bg-gray-600"
            }`}
            aria-label={`Tip ${i + 1}`}
          />
        ))}
      </div>
    </div>
  );
}
