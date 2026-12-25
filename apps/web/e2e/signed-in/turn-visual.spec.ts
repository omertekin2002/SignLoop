import { expect } from "@playwright/test";
import { open } from "./tasks";
import { ask, expectSound, retheme, test } from "./turns";

// A visual inside a reply: made by the tool, running in its sealed frame on the real page, the same after
// a reload on a phone, and in words when its page breaks.

const show = (title: string, html: string) => ({
  calls: [{ name: "show_visual", input: { title, description: `In words: ${title}.`, html } }],
});

/** The broken page's own error is the point of it. Anything else on the page is still a fault. */
function takeBrokenError(target: { issues: string[] }) {
  const others = target.issues.filter((issue) => issue !== "Page error: nothing is not defined");
  expect(others.length).toBeLessThan(target.issues.length);
  target.issues.splice(0, target.issues.length, ...others);
}

test("a visual works inside the reply, on a phone too, and a broken one is told in words", async ({ turns }) => {
  const stamp = Date.now();
  await turns.register({
    token: `E2E-VISUAL-${stamp}`,
    script: {
      kind: "tools",
      steps: [
        show(
          "Cost by term",
          '<label for="m">Months</label> <input id="m" type="number" value="2"> <output id="o" for="m"></output><script>const draw = () => { o.textContent = "Total " + m.value * 1200; }; m.addEventListener("input", draw); draw();</script>',
        ),
        show("Broken one", "<p>half</p><script>nothing.here()</script>"),
      ],
      answer: "The cost grows with the term.",
    },
  });
  const desk = await turns.newChat({ width: 1280, theme: "dark" });
  const { page } = desk;
  const { threadId } = await ask(page, `Show me the cost. E2E-VISUAL-${stamp}`);
  await expect(page.getByText("The cost grows with the term.")).toBeVisible();
  const visual = page.frameLocator('iframe[title="Cost by term"]');
  await expect(visual.getByText("Total 2400")).toBeVisible();
  await visual.getByLabel("Months").fill("10");
  await expect(visual.getByText("Total 12000")).toBeVisible();
  await expect(page.getByText(/This visual didn’t work/)).toBeVisible();
  await expect(page.getByText("In words: Broken one.")).toBeVisible();
  takeBrokenError(desk);
  await expectSound(desk, "dark", "visuals");

  const phone = await turns.device({ width: 320, height: 640, theme: "light", from: desk.context });
  await open(phone, `/dashboard?thread=${threadId}`);
  await expect(phone.page.frameLocator('iframe[title="Cost by term"]').getByText("Total 2400")).toBeVisible();
  await expect(phone.page.getByText(/This visual didn’t work/)).toBeVisible();
  takeBrokenError(phone);
  await phone.page.getByRole("button", { name: "In words" }).first().click();
  await expect(phone.page.getByText("In words: Cost by term.")).toBeVisible();
  await expectSound(phone, "light", "visuals at 320 px");
  await retheme(phone.page, "dark");
  await expect(phone.page.frameLocator('iframe[title="Cost by term"]').getByText("Total 2400")).toBeVisible();
});
