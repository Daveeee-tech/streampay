import Link from "next/link";
import { readTemplateVersionHistory } from "@/lib/stellar-read";
import TemplateVersionHistory from "@/components/TemplateVersionHistory";

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ limit?: string }>;
};

export default async function TemplateHistoryPage({ params, searchParams }: PageProps) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  if (!/^\\d+$/.test(id)) {
    return <main className="wrap"><h1>Invalid template id</h1></main>;
  }

  const templateId = Number(id);
  if (!Number.isSafeInteger(templateId) || templateId < 0) {
    return <main className="wrap"><h1>Invalid template id</h1></main>;
  }

  const requestedLimit = Number(query.limit ?? "25");
  const limit = Number.isSafeInteger(requestedLimit)
    ? Math.max(1, Math.min(50, requestedLimit))
    : 25;

  let history;
  try {
    history = await readTemplateVersionHistory(templateId, limit);
  } catch {
    return (
      <main className="wrap">
        <h1>Template #{templateId} version history</h1>
        <p role="alert">Unable to load template history. Please retry.</p>
        <Link href={`/templates/${templateId}/history?limit=${limit}`}>Retry history</Link>
      </main>
    );
  }

  const oldestLoaded = history.entries.at(-1)?.version ?? history.latestVersion;
  const hasOlderVersions = oldestLoaded > 1;

  return (
    <main className="wrap">
      <h1>Template #{templateId} version history</h1>
      <TemplateVersionHistory history={history} />
      {hasOlderVersions && (
        <p>
          <Link href={`/templates/${templateId}/history?limit=${Math.min(50, limit + 25)}`}>
            Show older versions
          </Link>
        </p>
      )}
      <p><Link href="/listings">Back to listings</Link></p>
    </main>
  );
}
