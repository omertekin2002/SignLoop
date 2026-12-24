"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { MessagesSquare } from "lucide-react";
import { toast } from "sonner";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { apiClient } from "@/lib/api-client";
import { getSettingsErrorMessage, type SettingsResponse } from "@/lib/settings";

type ChatPreferences = NonNullable<SettingsResponse["chat"]>;

function Check({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-start gap-3 text-sm [@media(pointer:coarse)]:min-h-11">
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
        className="mt-0.5 size-4 shrink-0 accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card"
      />
      <span>
        {label}
        <span className="block text-caption text-muted-foreground">
          {description}
        </span>
      </span>
    </label>
  );
}

/** How a reply at work deals with its owner. Only shown to accounts whose replies can do this. */
export function ChatPreferencesCard({ chat }: { chat: ChatPreferences }) {
  const queryClient = useQueryClient();
  const save = useMutation({
    mutationFn: async (change: Partial<ChatPreferences>) => {
      await apiClient.put("/settings", change);
    },
    onMutate: async (change) => {
      await queryClient.cancelQueries({ queryKey: ["settings"] });
      queryClient.setQueryData<SettingsResponse>(["settings"], (settings) =>
        settings?.chat
          ? { ...settings, chat: { ...settings.chat, ...change } }
          : settings,
      );
    },
    onError: (error) => toast.error(getSettingsErrorMessage(error)),
    // The composer reads its default from the usage answer.
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["settings"] }),
        queryClient.invalidateQueries({ queryKey: ["usage"] }),
      ]),
  });
  return (
    <Card className="settings-row">
      <CardHeader>
        <CardTitle as="h2">
          <MessagesSquare aria-hidden />
          Chat
        </CardTitle>
        <CardDescription>
          How SignLoop works on a reply, what happens meanwhile, and what it
          asks you first.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <Check
          checked={chat.effortAuto}
          disabled={save.isPending}
          onChange={(effortAuto) => save.mutate({ effortAuto })}
          label="Think longer automatically"
          description="On Auto, SignLoop raises its thinking level when your question needs it. When this is off, it answers first and offers to think longer."
        />
        <div className="grid min-w-0 gap-2">
          <label htmlFor="follow-up" className="text-[13px] font-medium text-subtle-foreground">
            A message you send meanwhile
          </label>
          <Select
            value={chat.followUp}
            disabled={save.isPending}
            onValueChange={(value) =>
              save.mutate({ followUp: value === "queue" ? "queue" : "steer" })
            }
          >
            <SelectTrigger id="follow-up">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="steer">Is added to the reply</SelectItem>
              <SelectItem value="queue">Waits for the next reply</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-caption text-muted-foreground">
            The other choice stays one press away in the chat.
          </p>
        </div>
        {chat.codeExecution ? (
          <div className="grid min-w-0 gap-2">
            <label htmlFor="code-execution" className="text-[13px] font-medium text-subtle-foreground">
              Python in replies
            </label>
            <Select
              value={chat.codeExecution}
              disabled={save.isPending}
              onValueChange={(value) =>
                save.mutate({ codeExecution: value === "ask" || value === "off" ? value : "auto" })
              }
            >
              <SelectTrigger id="code-execution">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="auto">Runs when a reply needs it</SelectItem>
                <SelectItem value="ask">Asks you first, once a reply</SelectItem>
                <SelectItem value="off">Off</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-caption text-muted-foreground">
              SignLoop writes the code and runs it in a private workspace of the
              chat, which has no internet access.
            </p>
          </div>
        ) : null}
        <fieldset className="space-y-2">
          <legend className="text-[13px] font-medium text-subtle-foreground">
            Ask before
          </legend>
          <Check
            checked={chat.longWorkAsk}
            disabled={save.isPending}
            onChange={(longWorkAsk) => save.mutate({ longWorkAsk })}
            label="Starting long work"
            description="SignLoop shows its plan first and waits for you to start it."
          />
          <p className="text-sm text-subtle-foreground">
            It always asks before it changes a contract’s decisions, notes,
            party or jurisdiction, and before it sends a request that could
            carry something from your private documents.
          </p>
        </fieldset>
      </CardContent>
    </Card>
  );
}
