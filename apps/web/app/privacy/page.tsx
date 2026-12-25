import { PageNav } from "@/components/page-nav";
import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy Policy · SignLoop",
  description: "How SignLoop collects, uses, and shares information.",
};

const ISSUES_URL = "https://github.com/omertekin2002/SignLoop/issues";

/** Explain storage, temporary chats, uploads, and data processing by external providers. */
export default function PrivacyPage() {
  return (
    <div className="app-page">
      <header className="app-header">
        <div className="mx-auto max-w-3xl space-y-3 px-4 pb-6 sm:px-6 lg:px-8">
          <PageNav home />
          <h1 className="app-title">Privacy Policy</h1>
          <p className="app-lede">Last updated December 21, 2026</p>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-4 pb-20 sm:px-6 lg:px-8">
        <article className="prose prose-dala max-w-none prose-headings:font-normal">
          <p>
            SignLoop is a personal, non-commercial project that helps you review contracts with
            AI. This policy explains what information SignLoop collects at{" "}
            <Link href="/">signloop.vercel.app</Link>, how it is used, and who it is shared with.
          </p>

          <h2>Information SignLoop collects</h2>
          <ul>
            <li>
              <strong>Account information.</strong> Sign-in is provided by WorkOS, which stores
              your email address, name, and sign-in method. If you choose Sign in with Google,
              Google shares your name, email address, and profile picture with WorkOS. Passwords
              are handled by WorkOS; SignLoop never sees them. SignLoop’s own database stores
              an internal account ID linked to your WorkOS user ID.
            </li>
            <li>
              <strong>Content you provide.</strong> Contracts and documents you upload, the text
              extracted from them, analyses, notes, decisions, projects and your settings.
              Saved chats can include images, task plans, proposed changes and your responses.
              Background tasks also save instructions, progress, source excerpts, file versions,
              scripts, test results and limited program output with the chat. They save a record
              of each check made on the result, what blocked a requirement, and the assumptions
              made. A task that uses the browser also saves the text of each page it captured,
              the page’s address, the steps that led to it and a screenshot. Background tasks,
              code execution and the browser are off unless the operator enables them for an
              account.
            </li>
            <li>
              <strong>Temporary chats.</strong> Temporary chats stay in your browser. Their messages
              are sent to AI providers to generate replies. If you choose to move a conversation
              to a saved chat, SignLoop stores its messages and limited excerpts from web results
              in your account. Copying only the draft leaves the conversation temporary.
              Files attached to temporary chats are processed to extract text and then kept
              only in your browser conversation. Saved-chat files and generated downloads
              are kept with the chat and removed when you delete it.
            </li>
            <li>
              <strong>Technical information.</strong> SignLoop’s hosting provider processes
              standard request logs, including IP addresses, to operate the service. SignLoop does
              not store IP addresses and does not use analytics or advertising trackers.
            </li>
          </ul>

          <h2>Cookies and browser storage</h2>
          <p>
            SignLoop uses an encrypted session cookie to keep you signed in and a short-lived
            cookie that protects the sign-in process. Your browser’s local storage remembers
            your theme, whether you have acknowledged the in-app privacy notice and, if you turn
            notifications on, for which account. These are
            needed for the service to work; none are used for tracking.
          </p>

          <h2>How information is used</h2>
          <p>Information is used only to:</p>
          <ul>
            <li>sign you in and keep your workspace private to your account;</li>
            <li>store your workspace and generate analyses and chat replies;</li>
            <li>enforce usage limits, using a one-way hash of your account ID; and</li>
            <li>keep the service secure and working.</li>
          </ul>
          <p>
            SignLoop does not sell your information, use it for advertising, or train its own
            models on it.
          </p>

          <h2>Who information is shared with</h2>
          <p>
            SignLoop relies on the service providers below. Each handles data under its own
            privacy policy, and some may process it in the United States or other countries.
          </p>
          <ul>
            <li>
              <strong>WorkOS</strong>: account sign-in and management.
            </li>
            <li>
              <strong>Google</strong>: only if you choose Sign in with Google.
            </li>
            <li>
              <strong>Vercel</strong> hosts SignLoop, stores private files and schedules
              background tasks. If you enable code execution for a task, SignLoop sends
              the script and copies of selected inputs to a temporary Vercel Sandbox.
              The program runs without network access. SignLoop requests removal of the
              sandbox after each run. If replies in your chats can run Python, each chat has a
              Vercel Sandbox of its own while it is in use, without network access: SignLoop copies
              the chat’s files into it, and contract text a reply needs, runs the code SignLoop
              wrote, and removes the sandbox once it has been idle for a few minutes. The code,
              what it printed and the files it made stay with the chat until you delete it.
              SignLoop gives Vercel’s workflow service, which schedules
              background tasks, only internal identifiers, and asks it to delete each run’s data
              when the run ends. Vercel can keep details about a run, such as its identifiers,
              status and times, for up to a year.
            </li>
            <li>
              <strong>Neon</strong>: the database that stores your workspace.
            </li>
            <li>
              <strong>Cloudflare</strong> stores larger files of chats that can run Python, in a
              private storage area only SignLoop’s server can read. They are deleted with the chat.
            </li>
            <li>
              <strong>Your browser’s push service</strong> (from Google, Mozilla, Apple or
              Microsoft): only if you turn notifications on. It delivers them encrypted, so it learns
              when SignLoop sends one, but not what it says. A notification names the chat only if
              you allow that. SignLoop keeps the address your browser gives it until you turn
              notifications off, sign out in that browser or delete your account.
            </li>
            <li>
              <strong>AI model providers.</strong> To produce analyses and replies, your messages,
              document text, and images are sent to AI models. When you’re signed in, both
              temporary and saved chats can also send stored analyses, draft comparisons,
              notes, decisions, party and jurisdiction details to AI providers. Saved chats can
              reuse their task plans and prior tool results in later replies. For tasks that
              run code, models can also receive the script, results and program output to
              check the work. Chat asks you to
              approve each proposed change to a contract record before applying it.
              When SignLoop’s Anthropic account is set up, requests go to Anthropic’s Claude
              first. Anthropic keeps requests and answers for up to 30 days, or up to two years if
              its safety systems flag them. If Claude is unavailable, or another model is chosen, requests go through
              a model gateway run by SignLoop’s developer, reached through ngrok’s tunneling
              service. The gateway reaches OpenAI models, and Anthropic models when one is
              chosen, through accounts run by SignLoop’s developer, and it also makes the images
              chat generates. OpenRouter is the last fallback and forwards requests to
              third-party model providers. SignLoop sends the gateway and OpenRouter a setting
              that asks the provider not to store the request. That is a request, not a
              guarantee: what a provider keeps depends on its own terms. Some providers,
              especially for free models, may log your prompts, use them to train models, or
              publish them.
            </li>
            <li>
              <strong>Langfuse (optional diagnostics).</strong> AI chat tracing is disabled by
              default. If the operator explicitly enables content recording, saved-chat prompts,
              replies, and tool inputs/results may be recorded in Langfuse. Temporary chats do
              not enable AI tracing, and the model calls a background task makes are never
              traced. Traces are kept until the operator deletes them;
              deleting a workspace item or your account does not automatically delete
              previously collected traces.
            </li>
            <li>
              <strong>Web search and page reading.</strong> When the assistant searches the web or
              reads a page, search queries and page addresses are sent to Brave Search,
              Tavily, Firecrawl, Google Gemini with Google Search, or Jina Reader. Brave keeps
              search queries for up to 90 days. Tavily may use them to improve its search and
              names no fixed time for deleting them. Firecrawl stores data in the United
              States and may process requests in other countries. SignLoop asks Jina Reader not
              to cache the pages it reads. The assistant may also fetch public web
              pages directly. It writes the searches itself and does not ask you first, also in a
              chat where it has read your contracts or files, so a search can contain details
              from them.
            </li>
            <li>
              <strong>The browser in background tasks.</strong> When a background task uses the
              browser, SignLoop’s server requests the public web pages it needs, and the files
              those pages load, directly from the websites that host them, without cookies or
              sign-in. Those sites see SignLoop’s server rather than you. SignLoop then opens
              copies of the pages in a temporary Vercel Sandbox, whose network access is switched
              off before it receives them. The browser never types, signs in, submits forms or
              downloads files. Page text and screenshots are saved with the task and sent to AI
              models to check the work.
            </li>
          </ul>
          <p>
            Because of this, do not upload information you cannot share with these providers.
            Redact personal and sensitive details before using SignLoop.
          </p>

          <h2>Information from Google</h2>
          <p>
            Sign in with Google gives SignLoop only your basic profile: your name, email address,
            and profile picture. SignLoop does not request access to Gmail, Google Drive, Google
            Calendar, or any other Google service, and does not receive Google access tokens. This
            information is used only to sign you in and is never sold or used for advertising.
            SignLoop’s use of information received from Google APIs adheres to the{" "}
            <a href="https://developers.google.com/terms/api-services-user-data-policy">
              Google API Services User Data Policy
            </a>
            , including the Limited Use requirements.
          </p>

          <h2>Getting a copy of your data</h2>
          <p>
            To download everything in your account, sign in and choose{" "}
            <strong>Download my data</strong> in <Link href="/settings" prefetch={false}>Settings</Link>.
            You get one ZIP file with your contracts and their extracted text, analyses, projects,
            reference documents, contract notes and decisions, saved chats with their messages,
            pending approvals, task plans, progress, checks and code runs, and settings as JSON,
            plus the original files you uploaded, the files and images in your saved chats, the
            screenshots your tasks took in the browser, and all
            saved draft versions. The export includes messages you moved to a saved chat.
            Conversations that remain temporary stay in your browser.
          </p>

          <h2>Retention and deletion</h2>
          <p>
            Your workspace is kept until you delete it. You can delete contracts, analyses,
            projects, reference documents, and saved chats in the app. Deleting removes the
            database records immediately; stored files are removed by a cleanup job that runs
            daily. Providers’ own logs and backups may persist for limited periods under their
            policies.
          </p>
          <p>
            What a background task saved, including its checks, files and browser screenshots,
            is kept with its saved chat and deleted when you delete that chat or your account.
            The copies of web pages that the browser works from are deleted when the task ends.
          </p>
          <p>
            To delete your account entirely, sign in and choose <strong>Delete account</strong>{" "}
            in <Link href="/settings" prefetch={false}>Settings</Link>. This immediately and permanently deletes
            your contracts, uploaded files, analyses, projects, reference documents, saved chats
            with their images and files, settings, SignLoop’s internal account ID, and your WorkOS
            sign-in account, and signs you out. Uploaded files are erased from storage by the
            cleanup job, which runs daily, usually within a day. It cannot be undone. Temporary
            chats stay in your browser until you clear them.
          </p>
          <p>
            SignLoop keeps a one-way hash of the deleted sign-in account’s identifier so that
            old sessions cannot recreate your account. This record contains no workspace content,
            email address, or internal account ID.
          </p>

          <h2>Security</h2>
          <p>
            Connections to SignLoop use HTTPS, session cookies are encrypted, and workspace data
            is scoped to your account. No system is perfectly secure, so avoid uploading
            information whose exposure would cause serious harm.
          </p>

          <h2>Children</h2>
          <p>SignLoop is not intended for children under 16.</p>

          <h2>Changes to this policy</h2>
          <p>
            Updates will be posted on this page with a new “Last updated” date.
          </p>

          <h2>Contact</h2>
          <p>
            For privacy questions or requests, open an issue on{" "}
            <a href={ISSUES_URL}>SignLoop’s GitHub repository</a>.
          </p>
        </article>
      </main>
    </div>
  );
}
