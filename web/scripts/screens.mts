/**
 * Opens every screen in a real browser against the demo school, saves a
 * picture of each at desk and phone width in screenshots/, and fails on
 * anything axe finds, on a page wider than the phone, and on errors in the
 * console.
 *
 *   pnpm seed:demo, pnpm dev in the API, and pnpm dev here, then
 *   pnpm screens
 *
 * ONLY=mpesa runs the screens with that in their name.
 *
 * It changes nothing: it opens forms and previews, and sends none of them.
 */
import { mkdirSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { chromium, type Page } from "playwright-core";

const {
  WEB_URL = "http://demo.localhost:3000",
  EMAIL = "bursar@demo.school",
  PASSWORD = "demo-password-2026",
  CHROMIUM = "/usr/bin/chromium",
  ONLY,
} = process.env;

const SIZES = [
  { name: "desk", width: 1280, height: 800 },
  { name: "phone", width: 360, height: 740 },
];

interface Screen {
  name: string;
  path: string;
  /** Text that is there once the page has its figures. */
  ready: RegExp;
  signedOut?: boolean;
  /** Opens something on the page first. */
  then?: (page: Page) => Promise<unknown>;
}

const SHEET = [
  "admission_number,given_name,family_name,admitted_on,grade,stream,guardian_name,guardian_phone",
  "2026/901,Achieng',Odhiambo,2026-01-06,Grade 1,Blue,Mary Odhiambo,0712 345 678",
  "2026/902,Kiprono,Rono,06/13/2026,Grade 12,Blue,Sarah Rono,12345",
].join("\n");

const SCREENS: Screen[] = [
  { name: "sign-in", path: "/sign-in", ready: /Sign in/, signedOut: true },
  { name: "forgot-password", path: "/forgot-password", ready: /Send the link/, signedOut: true },
  { name: "reset-password", path: "/reset-password?token=x", ready: /Change my password/, signedOut: true },
  { name: "accept-invitation", path: "/accept-invitation?token=x", ready: /Accept/, signedOut: true },
  { name: "balances", path: "/", ready: /pupils? owes?/ },
  { name: "class", path: "/", ready: /pupils? owes?/, then: page => open(page, page.locator("tbody a").first(), /of \d+ pupils/) },
  { name: "find-pupil", path: "/pupils?q=wan", ready: /match(es)? “wan”/ },
  { name: "account", path: "/pupils?q=2019%2F006", ready: /match(es)?/, then: page => open(page, page.locator("tbody a").first(), /Payments/) },
  {
    name: "record-payment",
    path: "/pupils?q=2019%2F006",
    ready: /match(es)?/,
    then: async (page) => {
      await open(page, page.locator("tbody a").first(), /Payments/);
      await page.getByRole("button", { name: "Record a payment" }).click();
      await page.getByRole("button", { name: /^Record/ }).click();
      await page.getByText("Type the amount").waitFor();
    },
  },
  { name: "mpesa", path: "/mpesa", ready: /waiting for a pupil|has a pupil/ },
  {
    name: "mpesa-someone-else",
    path: "/mpesa",
    ready: /waiting for a pupil/,
    then: async (page) => {
      await page.getByRole("button", { name: /Someone else|Find the pupil/ }).first().click();
      await page.getByLabel("Find the pupil").fill("otieno");
      await page.getByRole("button", { name: /^Match to .*Otieno/ }).first().waitFor();
    },
  },
  { name: "mpesa-matched", path: "/mpesa?show=matched", ready: /Showing|Payments matched/ },
  { name: "mpesa-aside", path: "/mpesa?show=aside", ready: /set aside/i },
  {
    name: "reminders",
    path: "/reminders",
    ready: /See who would get it/,
    then: async (page) => {
      await page.getByRole("button", { name: "See who would get it" }).click();
      await page.getByRole("button", { name: /^Send \d+/ }).waitFor();
    },
  },
  { name: "import", path: "/import", ready: /Your sheet/ },
  {
    name: "import-problems",
    path: "/import",
    ready: /Your sheet/,
    then: async (page) => {
      await page.getByLabel("Your sheet").setInputFiles({ name: "grade 1.csv", mimeType: "text/csv", buffer: Buffer.from(SHEET) });
      await page.getByText(/things to put right/).waitFor();
    },
  },
];

async function open(page: Page, link: ReturnType<Page["locator"]>, ready: RegExp) {
  await link.click();
  await page.getByText(ready).first().waitFor();
}

const jobs = SCREENS.filter(s => !ONLY || new RegExp(ONLY).test(s.name)).flatMap(screen => SIZES.map(size => ({ screen, size })));
if (jobs.length === 0) {
  console.error(`No screen has "${ONLY}" in its name. They are: ${SCREENS.map(s => s.name).join(", ")}.`);
  process.exit(1);
}

mkdirSync("screenshots", { recursive: true });
const browser = await chromium.launch({ executablePath: CHROMIUM });
const wrong: string[] = [];

const inside = await browser.newContext({ baseURL: WEB_URL, reducedMotion: "reduce" });
const door = await browser.newContext({ baseURL: WEB_URL, reducedMotion: "reduce" });

const entry = await inside.newPage();
await entry.goto("/");
await entry.getByLabel("Email").fill(EMAIL);
await entry.getByLabel("Password").fill(PASSWORD);
await entry.getByRole("button", { name: "Sign in" }).click();
await entry.getByRole("navigation", { name: "Main" }).waitFor();
await entry.close();

async function look({ screen, size: { name: size, width, height } }: typeof jobs[number]) {
  const where = `${screen.name} (${size})`;
  const picture = `screenshots/${screen.name}-${size}`;
  const page = await (screen.signedOut ? door : inside).newPage();
  page.on("console", message => message.type() === "error" && wrong.push(`${where}: console: ${message.text()}`));
  page.on("pageerror", error => wrong.push(`${where}: ${error.message}`));
  try {
    await page.setViewportSize({ width, height });
    await page.goto(screen.path);
    await page.waitForFunction(() => Object.keys(document.body.querySelector("button, a, input") ?? {}).some(key => key.startsWith("__reactProps")));
    await page.getByText(screen.ready).first().waitFor({ timeout: 15_000 });
    await screen.then?.(page);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: `${picture}.png`, fullPage: true });
    const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (over > 0)
      wrong.push(`${where}: ${over}px wider than the screen`);
    const { violations, incomplete } = await new AxeBuilder({ page }).exclude("nextjs-portal").analyze();
    for (const v of violations)
      wrong.push(`${where}: ${v.id}: ${v.help}: ${v.nodes.slice(0, 3).map(n => n.target.join(" ")).join("; ")}`);
    // axe is unsure about text the same colour as what is behind it, in case it is hidden on purpose. Here it never is.
    for (const node of incomplete.flatMap(v => v.nodes).filter(n => n.any.some(c => c.data?.messageKey === "equalRatio")))
      wrong.push(`${where}: cannot be seen: ${node.html}`);
  }
  catch (error) {
    wrong.push(`${where}: ${(error as Error).message.split("\n")[0]}`);
    await page.screenshot({ path: `${picture}-failed.png`, fullPage: true }).catch(() => {});
  }
  await page.close();
}

// Two at a time. More of them only slow each other down on an ordinary laptop.
const waiting = jobs.values();
await Promise.all(Array.from({ length: 2 }, async () => {
  for (const job of waiting)
    await look(job);
}));

await browser.close();
console.log(wrong.length === 0 ? "Every screen is right." : wrong.sort().join("\n"));
process.exitCode = wrong.length === 0 ? 0 : 1;
