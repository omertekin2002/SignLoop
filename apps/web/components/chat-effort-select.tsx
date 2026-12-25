"use client";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { EffortChoice, EffortLevel } from "@/lib/chat-turn-events";
import { LEVEL_LABELS } from "@/lib/chat-turn-view";

const CHOICES: { value: EffortChoice; label: string; description: string }[] = [
  {
    value: "auto",
    label: "Auto",
    description: "Starts at Thinking for contracts and Instant otherwise.",
  },
  {
    value: "instant",
    label: LEVEL_LABELS.instant,
    description: "Fastest. Can still search the web.",
  },
  {
    value: "thinking",
    label: LEVEL_LABELS.thinking,
    description: "Takes more time to reason and plan.",
  },
  {
    value: "deep",
    label: LEVEL_LABELS.deep,
    description: "For long research, analysis and documents.",
  },
];

/** How hard the next message's reply thinks. `level`: where Auto begins in this chat. */
export function EffortSelect({
  choice,
  level,
  onChange,
  disabled,
}: {
  choice: EffortChoice;
  level: EffortLevel;
  onChange: (choice: EffortChoice) => void;
  disabled: boolean;
}) {
  const name =
    choice === "auto" ? `Auto · ${LEVEL_LABELS[level]}` : LEVEL_LABELS[choice];
  return (
    <Select
      value={choice}
      disabled={disabled}
      onValueChange={(value) => onChange(value as EffortChoice)}
    >
      <SelectTrigger
        aria-label={`Thinking level: ${name}`}
        className="h-9 w-auto min-w-0 border-transparent bg-transparent px-2 text-[13px] text-subtle-foreground hover:border-transparent hover:bg-muted hover:text-foreground [@media(pointer:coarse)]:min-h-11"
      >
        <SelectValue>
          {choice === "auto" ? (
            <>
              Auto
              {/* A phone has no room for it beside the other buttons; the name still says it. */}
              <span className="max-sm:hidden"> · {LEVEL_LABELS[level]}</span>
            </>
          ) : (
            name
          )}
        </SelectValue>
      </SelectTrigger>
      <SelectContent align="start" className="w-72">
        {CHOICES.map(({ value, label, description }) => (
          <SelectItem key={value} value={value} textValue={label}>
            <span className="block">{label}</span>
            <span className="block text-caption font-normal text-muted-foreground">
              {description}
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
