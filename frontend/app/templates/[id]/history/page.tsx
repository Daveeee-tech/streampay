import Link from "next/link";
import { formatMessage } from "@/lib/i18n/format";
import { resolveRequestLocale } from "@/lib/i18n/server";
import { readTemplateVersionHistory } from "@/lib/stellar-read";
import TemplateVersionHistory from "@/components/TemplateVersionHistory";

type PageProps = {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ limit?: string; before?: string }>;
};

export default async function TemplateHistoryPage({ params, searchParams }: PageProps) {
  const [{ id }, query, locale] = await Promise.all([params, searchParams, resolveRequestLocale()]);
  if (!/^\d+$/.test(id)) {
    return <main className="wrap"><h1>{formatMessage(locale, "templateHistory.invalidId")}</h1></main>;
  }

  const templateId = Number(id);
  if (!Number.isSafeInteger(templateId) || templateId < 0) {
    return <main className="wrap"><h1>{formatMessage(locale, "templateHistory.invalidId")}</h1></main>;
  }

  const requestedLimit = Number(query.limit ?? "25");
  const requestedBefore = query.before === undefined ? undefined : Number(query.before);
  const limit = Number.isSafeInteger(requestedLimit)
    ? Math.max(1, Math.min(50, requestedLimit))
    : 25;

  if (requestedBefore !== undefined && (!Number.isSafeInteger(requestedBefore) || requestedBefore < 1)) {
    return <main className="wrap"><h1>{formatMessage(locale, "templateHistory.invalidCursor")}</h1></main>;
  }

  let history;
  try {
    history = await readTemplateVersionHistory(templateId, limit, requestedBefore);
  } catch {
    return (
      <main className="wrap">
        <h1>{formatMessage(locale, "templateHistory.pageTitle", { id: templateId })}</h1>
        <p role="alert">{formatMessage(locale, "templateHistory.loadError")}</p>
        <Link href={`/templates/${templateId}/history?limit=${limit}`}>{formatMessage(locale, "templateHistory.retry")}</Link>
      </main>
    );
  }

  const oldestLoaded = history.entries.at(-1)?.version ?? (requestedBefore ?? history.latestVersion);
  const hasOlderVersions = oldestLoaded > 1;

  return (
    <main className="wrap">
      <h1>{formatMessage(locale, "templateHistory.pageTitle", { id: templateId })}</h1>
      <TemplateVersionHistory history={history} />
      {hasOlderVersions && (
        <p>
          <Link href={`/templates/${templateId}/history?limit=${limit}&before=${oldestLoaded - 1}`}>
            {formatMessage(locale, "templateHistory.showOlder")}
          </Link>
        </p>
      )}
      <p><Link href="/listings">{formatMessage(locale, "templateHistory.backToListings")}</Link></p>
    </main>
  );
}
