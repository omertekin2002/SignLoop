import { LandingHero } from "@/components/landing-hero";
import Dashboard from "@/components/dashboard";
import { WorkspaceBoundary } from "@/components/providers";

type HomeProps = {
  searchParams?: Promise<{
    chat?: string | string[];
    q?: string | string[];
  }>;
};

const MAX_INITIAL_PROMPT_LENGTH = 4000;

function normalizeInitialPrompt(value: string | string[] | undefined): string | undefined {
  const rawValue = Array.isArray(value) ? value[0] : value;
  const prompt = rawValue?.trim().slice(0, MAX_INITIAL_PROMPT_LENGTH);
  return prompt || undefined;
}

export default async function Home({ searchParams }: HomeProps) {
  const params = await searchParams;
  const prompt = normalizeInitialPrompt(params?.q);
  const chat = Array.isArray(params?.chat) ? params.chat[0] : params?.chat;
  if (!prompt && chat !== "1") return <LandingHero />;

  return (
    <WorkspaceBoundary>
      <Dashboard startTemporary initialTemporaryPrompt={prompt} />
    </WorkspaceBoundary>
  );
}
