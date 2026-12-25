import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";

const push = vi.hoisted(() => ({ pushState: vi.fn(), turnPushOn: vi.fn(), turnPushOff: vi.fn(), forgetPush: vi.fn() }));
const signOut = vi.hoisted(() => vi.fn());
vi.mock("@/lib/push-client", () => push);
vi.mock("@workos-inc/authkit-nextjs/components", () => ({ useAuth: () => ({ user: { id: "a" }, signOut }) }));
import { ChatNotifications } from "./chat-notifications";
import { useSignOut } from "./use-sign-out";

const onTitles = vi.fn();
const show = () => render(<ChatNotifications titles={false} saving={false} onTitles={onTitles} />);
const here = () => screen.getByRole("checkbox", { name: /^Notify me in this browser/ });
beforeEach(() => vi.resetAllMocks());

it("turns notifications on and off in this browser, and names chats only when asked to", async () => {
  push.pushState.mockResolvedValue("off");
  push.turnPushOn.mockResolvedValue("on");
  push.turnPushOff.mockResolvedValue("off");
  show();
  expect(here()).toBeDisabled();
  await waitFor(() => expect(here()).toBeEnabled());
  await userEvent.setup({ delay: null }).click(here());
  expect(push.turnPushOn).toHaveBeenCalledExactlyOnceWith("a");
  await waitFor(() => expect(here()).toBeChecked());
  await userEvent.setup({ delay: null }).click(here());
  await waitFor(() => expect(here()).not.toBeChecked());
  const titles = screen.getByRole("checkbox", { name: /^Name the chat/ });
  expect(titles).not.toBeChecked();
  await userEvent.setup({ delay: null }).click(titles);
  expect(onTitles).toHaveBeenCalledExactlyOnceWith(true);
});

it("explains a blocked permission and a browser that cannot", async () => {
  push.pushState.mockResolvedValue("off");
  push.turnPushOn.mockResolvedValue("denied");
  const { unmount } = show();
  await waitFor(() => expect(here()).toBeEnabled());
  await userEvent.setup({ delay: null }).click(here());
  expect(await screen.findByText(/blocks notifications/)).toBeVisible();
  expect(here()).toBeDisabled();
  expect(here()).not.toBeChecked();
  unmount();
  push.pushState.mockResolvedValue("unsupported");
  show();
  expect(await screen.findByText(/can’t receive/)).toBeVisible();
});

it("says why it did not work, in words of ours", async () => {
  push.pushState.mockResolvedValue("off");
  push.turnPushOn.mockRejectedValueOnce(new Error("Notifications could not be changed. Please try again."));
  show();
  await waitFor(() => expect(here()).toBeEnabled());
  await userEvent.setup({ delay: null }).click(here());
  expect(await screen.findByRole("alert")).toHaveTextContent("could not be changed");
  push.turnPushOn.mockRejectedValueOnce(new DOMException("Registration failed - push service error", "AbortError"));
  await userEvent.setup({ delay: null }).click(here());
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("could not turn notifications on"));
});

it("ends this browser's notifications before the session ends", async () => {
  const order: string[] = [];
  push.forgetPush.mockImplementation(async () => void order.push("forget"));
  signOut.mockImplementation(async () => void order.push("sign out"));
  function Out() {
    const leave = useSignOut();
    return <button onClick={() => void leave()}>Sign out</button>;
  }
  render(<Out />);
  await userEvent.setup({ delay: null }).click(screen.getByRole("button"));
  expect(order).toEqual(["forget", "sign out"]);
});
