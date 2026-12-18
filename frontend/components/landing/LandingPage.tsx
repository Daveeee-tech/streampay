"use client";

/**
 * LandingPage — marketing front door shown to disconnected visitors at `/`.
 *
 * Once a wallet connects, app/page.tsx swaps this for the existing
 * dashboard; no routes move and no app flow changes. All figures on this
 * page are illustrative placeholders, and the anchor off-ramp is labelled
 * as roadmap throughout — it is not a live feature.
 */

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useT } from "@/lib/i18n/provider";
import WalletButton from "@/components/WalletButton";
import "./landing.css";

const GITHUB_URL = "https://github.com/Neziahtech/streampay";
const DEMO_MONTHLY = 3200;
const SECONDS_PER_MONTH = 30 * 24 * 60 * 60;
const DEMO_RATE = DEMO_MONTHLY / SECONDS_PER_MONTH;

function money(value: number, digits = 2): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

/** Live accruing-balance demo card (illustrative figures only). */
function StreamDemoCard() {
  const t = useT();
  const [claimable, setClaimable] = useState(0);
  const [claimed, setClaimed] = useState(0);
  const [paused, setPaused] = useState(false);
  const lastTick = useRef<number | null>(null);

  useEffect(() => {
    if (paused) {
      lastTick.current = null;
      return;
    }
    const id = window.setInterval(() => {
      const now = performance.now();
      if (lastTick.current !== null) {
        const elapsedSeconds = (now - lastTick.current) / 1000;
        setClaimable((prev) =>
          Math.min(prev + DEMO_RATE * elapsedSeconds, DEMO_MONTHLY)
        );
      }
      lastTick.current = now;
    }, 100);
    return () => window.clearInterval(id);
  }, [paused]);

  return (
    <div className="landing-demo card" aria-label={t("landing.demoAria")}>
      <div className="landing-demo-head">
        <div>
          <div className="landing-demo-name">{t("landing.demoName")}</div>
          <div className="muted">{t("landing.demoSub")}</div>
        </div>
        <span
          className={paused ? "landing-badge landing-badge-paused" : "landing-badge"}
        >
          {paused ? t("landing.paused") : t("landing.streaming")}
        </span>
      </div>
      <div className="landing-demo-label">{t("landing.demoClaimable")}</div>
      <div className="landing-demo-amount" aria-live="off">
        ${money(claimable, 4)}
      </div>
      <div className="muted">
        + ${DEMO_RATE.toFixed(6)} {t("landing.perSecondSuffix")}{money(DEMO_MONTHLY, 0)} {t("landing.perMonth")}</div>
      <dl className="landing-demo-stats">
        <div>
          <dt>{t("landing.escrowFunded")}</dt>
          <dd>${money(DEMO_MONTHLY)}</dd>
        </div>
        <div>
          <dt>{t("landing.claimedSoFar")}</dt>
          <dd>${money(claimed)}</dd>
        </div>
      </dl>
      <div className="landing-demo-actions">
        <button
          type="button"
          onClick={() => {
            setClaimed((prev) => prev + claimable);
            setClaimable(0);
          }}
        >
          {t("landing.claimBalance")}</button>
        <button
          type="button"
          className="landing-btn-secondary"
          aria-pressed={paused}
          onClick={() => setPaused((prev) => !prev)}
        >
          {paused ? t("landing.resumeStream") : t("landing.pauseStream")}
        </button>
      </div>
      <p className="muted">
        {t("landing.demoNote")}</p>
    </div>
  );
}

/** Salary-per-second simulator (illustrative arithmetic). */
function Simulator() {
  const t = useT();
  const [monthly, setMonthly] = useState(DEMO_MONTHLY);
  const [accrued, setAccrued] = useState(0);
  const rate = monthly / SECONDS_PER_MONTH;

  useEffect(() => {
    const started = performance.now();
    const id = window.setInterval(() => {
      setAccrued(((performance.now() - started) / 1000) * rate);
    }, 100);
    return () => window.clearInterval(id);
  }, [rate]);

  return (
    <div className="card">
      <label htmlFor="landing-sim-amount">{t("landing.monthlyAmount")}</label>
      <p className="muted" id="landing-sim-help">
        {t("landing.monthlyHelp")}</p>
      <input
        id="landing-sim-amount"
        type="range"
        min={500}
        max={10000}
        step={100}
        value={monthly}
        aria-describedby="landing-sim-help"
        onChange={(e) => setMonthly(Number(e.target.value))}
      />
      <div className="landing-sim-monthly">
        ${money(monthly, 0)} <span className="muted">{t("landing.perMonth")}</span>
      </div>
      <dl className="landing-sim-grid">
        <div>
          <dt>{t("landing.perSecond")}</dt>
          <dd>${rate.toFixed(6)}</dd>
        </div>
        <div>
          <dt>{t("landing.perHour")}</dt>
          <dd>${money(rate * 3600)}</dd>
        </div>
        <div>
          <dt>{t("landing.perDay")}</dt>
          <dd>${money(rate * 86400)}</dd>
        </div>
        <div>
          <dt>{t("landing.perWeek")}</dt>
          <dd>${money(rate * 604800)}</dd>
        </div>
      </dl>
      <p>
        {t("landing.accruedSince")}{" "}
        <strong>${money(accrued, 4)}</strong> {t("landing.accruedNote")}</p>
    </div>
  );
}

const USE_CASES = [
  {
    id: "payroll",
    label: "landing.case.payroll.label",
    heading: "landing.case.payroll.heading",
    body: "landing.case.payroll.body",
    points: ["landing.case.payroll.point1", "landing.case.payroll.point2", "landing.case.payroll.point3"] as const,
    example: "landing.case.payroll.example",
  },
  {
    id: "vesting",
    label: "landing.case.vesting.label",
    heading: "landing.case.vesting.heading",
    body: "landing.case.vesting.body",
    points: ["landing.case.vesting.point1", "landing.case.vesting.point2", "landing.case.vesting.point3"] as const,
    example: "landing.case.vesting.example",
  },
  {
    id: "subscriptions",
    label: "landing.case.subscriptions.label",
    heading: "landing.case.subscriptions.heading",
    body: "landing.case.subscriptions.body",
    points: ["landing.case.subscriptions.point1", "landing.case.subscriptions.point2", "landing.case.subscriptions.point3"] as const,
    example: "landing.case.subscriptions.example",
  },
  {
    id: "contractors",
    label: "landing.case.contractors.label",
    heading: "landing.case.contractors.heading",
    body: "landing.case.contractors.body",
    points: ["landing.case.contractors.point1", "landing.case.contractors.point2", "landing.case.contractors.point3"] as const,
    example: "landing.case.contractors.example",
  },
] as const;

function UseCases() {
  const t = useT();
  const [active, setActive] = useState<(typeof USE_CASES)[number]["id"]>(
    "payroll"
  );
  const current = USE_CASES.find((c) => c.id === active) ?? USE_CASES[0];

  return (
    <div>
      <div className="landing-tabs" role="tablist" aria-label={t("landing.useCases")}>
        {USE_CASES.map((c) => (
          <button
            key={c.id}
            type="button"
            role="tab"
            id={`landing-tab-${c.id}`}
            aria-selected={active === c.id}
            aria-controls={`landing-panel-${c.id}`}
            className={
              active === c.id
                ? "landing-tab landing-tab-active"
                : "landing-tab"
            }
            onClick={() => setActive(c.id)}
          >
            {t(c.label)}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`landing-panel-${current.id}`}
        aria-labelledby={`landing-tab-${current.id}`}
        className="card"
      >
        <h3>{t(current.heading)}</h3>
        <p>{t(current.body)}</p>
        <ul>
          {current.points.map((point) => (
            <li key={point}>{t(point)}</li>
          ))}
        </ul>
        <p className="muted">{t("landing.illustrativeStream")}{" "}{t(current.example)}</p>
      </div>
    </div>
  );
}

const FAQS = [
  { q: "landing.faq1.q", a: "landing.faq1.a" },
  { q: "landing.faq2.q", a: "landing.faq2.a" },
  { q: "landing.faq3.q", a: "landing.faq3.a" },
  { q: "landing.faq4.q", a: "landing.faq4.a" },
  { q: "landing.faq5.q", a: "landing.faq5.a" },
  { q: "landing.faq6.q", a: "landing.faq6.a" },
] as const;

export default function LandingPage() {
  const t = useT();
  return (
    <main className="wrap landing">
      <header className="landing-nav">
        <span className="landing-logo">{t("landing.brandLower")}</span>
        <nav aria-label={t("landing.navAria")}>
          <a href="#how-it-works">{t("landing.howItWorks")}</a>
          <a href="#off-ramp">{t("landing.offRamp")}</a>
          <a href="#use-cases">{t("landing.useCases")}</a>
          <a href="#developers">{t("landing.developers")}</a>
          <a href="#faq">{t("landing.faq")}</a>
          <Link href="/benchmarks">{t("landing.benchmarks")}</Link>
          <Link href="/docs">{t("landing.apiDocs")}</Link>
          <Link href="/listings">{t("landing.browse")}</Link>
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            {t("landing.githubLink")}</a>
        </nav>
      </header>

      <section className="landing-hero" aria-labelledby="landing-hero-title">
        <div>
          <div className="kicker mono">{t("landing.heroKicker")}</div>
          <h1 id="landing-hero-title" className="landing-hero-title">
            {t("landing.heroTitle")}</h1>
          <p className="landing-lede">
            {t("landing.heroBody")}</p>
          <div className="landing-cta-row">
            <WalletButton />
            <a
              className="landing-btn-link"
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
            >
              {t("landing.viewGithub")}</a>
            <a className="landing-btn-link" href="#how-it-works">
              {t("landing.seeHow")}</a>
          </div>
          <p className="muted">
            {t("landing.heroTrust")}</p>
        </div>
        <StreamDemoCard />
      </section>

      <section id="how-it-works" aria-labelledby="landing-how-title">
        <h2 id="landing-how-title">
          {t("landing.howTitle")}</h2>
        <p>
          {t("landing.howBody")}</p>
        <div className="landing-grid-3">
          <article className="card">
            <div className="landing-step">01</div>
            <h3>{t("landing.step1Title")}</h3>
            <p>
              {t("landing.step1Body")}</p>
          </article>
          <article className="card">
            <div className="landing-step">02</div>
            <h3>{t("landing.step2Title")}</h3>
            <p>
              {t("landing.step2Body")}</p>
          </article>
          <article className="card">
            <div className="landing-step">03</div>
            <h3>{t("landing.step3Title")}</h3>
            <p>
              {t("landing.step3Body")}</p>
          </article>
        </div>
      </section>

      <section aria-labelledby="landing-sim-title">
        <h2 id="landing-sim-title">{t("landing.simTitle")}</h2>
        <p>
          {t("landing.simBody")}</p>
        <Simulator />
      </section>

      <section id="off-ramp" aria-labelledby="landing-offramp-title">
        <div className="kicker mono">{t("landing.offrampKicker")}</div>
        <h2 id="landing-offramp-title">{t("landing.offrampTitle")}</h2>
        <p>
          {t("landing.offrampBody")}</p>
        <div className="landing-grid-3">
          <article className="card">
            <h3>{t("landing.offrampCard1Title")}</h3>
            <p>
              {t("landing.offrampCard1Body")}</p>
          </article>
          <article className="card">
            <h3>{t("landing.offrampCard2Title")}</h3>
            <p>
              {t("landing.offrampCard2Body")}</p>
          </article>
          <article className="card">
            <h3>{t("landing.offrampCard3Title")}</h3>
            <p>
              {t("landing.offrampCard3Body")}</p>
          </article>
        </div>
        <ol className="landing-route">
          <li>
            <strong>{t("landing.flow1Title")}</strong> {t("landing.flow1Body")}</li>
          <li>
            <strong>{t("landing.flow2Title")}</strong> {t("landing.flow2Body")}</li>
          <li>
            <strong>{t("landing.flow3Title")}</strong> {t("landing.flow3Body")}</li>
          <li>
            <strong>{t("landing.flow4Title")}</strong> {t("landing.flow4Body")}</li>
        </ol>
        <p className="muted">
          {t("landing.offrampNote")}</p>
      </section>

      <section id="use-cases" aria-labelledby="landing-usecases-title">
        <h2 id="landing-usecases-title">{t("landing.useCasesTitle")}</h2>
        <p>{t("landing.useCasesBody")}</p>
        <UseCases />
      </section>

      <section id="developers" aria-labelledby="landing-dev-title">
        <h2 id="landing-dev-title">{t("landing.devTitle")}</h2>
        <p>
          {t("landing.devBody")}</p>
        <div className="landing-grid-3">
          <article className="card">
            <h3>{t("landing.sorobanContracts")}</h3>
            <p>{t("landing.devCard1Body")}</p>
          </article>
          <article className="card">
            <h3>{t("landing.sdksCli")}</h3>
            <p>{t("landing.devCard2Body")}</p>
          </article>
          <article className="card">
            <h3>{t("landing.openContribution")}</h3>
            <p>{t("landing.devCard3Body")}</p>
          </article>
        </div>
        <pre className="landing-code" aria-label={t("landing.sdkExampleAria")}>
          {`// Illustrative example — see the repo for the real API
import { StreamPay } from "@streampay/sdk";

const client = new StreamPay({ network: "testnet" });

// Fund a month of salary into escrow
const stream = await client.createStream({
  recipient: "G...RECIPIENT",
  asset: "USDC",
  amount: "3200",
  durationDays: 30,
});

// It accrues every second from here
const claimable = await stream.claimableBalance();
await stream.claim(); // recipient withdraws`}
        </pre>
        <p className="muted">
          {t("landing.snippetNote")}{" "}
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            {t("landing.githubRepo")}</a>
          .
        </p>
      </section>

      <section aria-labelledby="landing-trust-title">
        <h2 id="landing-trust-title">
          {t("landing.trustTitle")}</h2>
        <p>
          {t("landing.trustBody")}</p>
        <div className="landing-grid-3">
          <article className="card">
            <h3>{t("landing.nonCustodial")}</h3>
            <p>
              {t("landing.trustCard1Body")}</p>
          </article>
          <article className="card">
            <h3>{t("landing.sorobanContracts")}</h3>
            <p>
              {t("landing.trustCard2Body")}</p>
          </article>
          <article className="card">
            <h3>{t("landing.openSource")}</h3>
            <p>
              {t("landing.trustCard3Body")}</p>
          </article>
        </div>
      </section>

      <section aria-labelledby="landing-roadmap-title">
        <h2 id="landing-roadmap-title">{t("landing.roadmapTitle")}</h2>
        <p>
          {t("landing.roadmapBody")}</p>
        <div className="landing-grid-3">
          <article className="card">
            <h3>{t("landing.roadmapNow")}</h3>
            <ul>
              <li>{t("landing.roadmapNow1")}</li>
              <li>{t("landing.roadmapNow2")}</li>
              <li>{t("landing.roadmapNow3")}</li>
            </ul>
          </article>
          <article className="card">
            <h3>{t("landing.roadmapNext")}</h3>
            <ul>
              <li>{t("landing.roadmapNext1")}</li>
              <li>{t("landing.roadmapNext2")}</li>
              <li>{t("landing.roadmapNext3")}</li>
            </ul>
          </article>
          <article className="card">
            <h3>{t("landing.roadmapLater")}</h3>
            <ul>
              <li>{t("landing.roadmapLater1")}</li>
              <li>{t("landing.roadmapLater2")}</li>
              <li>{t("landing.roadmapLater3")}</li>
            </ul>
          </article>
        </div>
      </section>

      <section id="faq" aria-labelledby="landing-faq-title">
        <h2 id="landing-faq-title">{t("landing.faqTitle")}</h2>
        {FAQS.map((faq) => (
          <details key={faq.q} className="card landing-faq">
            <summary>{t(faq.q)}</summary>
            <p>{t(faq.a)}</p>
          </details>
        ))}
      </section>

      <section className="landing-final" aria-labelledby="landing-final-title">
        <h2 id="landing-final-title">{t("landing.finalTitle")}</h2>
        <p>
          {t("landing.finalBody")}</p>
        <div className="landing-cta-row">
          <WalletButton />
          <a
            className="landing-btn-link"
            href={GITHUB_URL}
            target="_blank"
            rel="noreferrer"
          >
            {t("landing.viewGithub")}</a>
          <a className="landing-btn-link" href="#how-it-works">
            {t("landing.howItWorks")}</a>
        </div>
      </section>

      <footer className="landing-footer">
        <div>
          <strong>{t("landing.brandLower")}</strong>
          <p className="muted">{t("landing.footerTagline")}</p>
        </div>
        <nav aria-label={t("landing.footerAria")}>
          <a href="#how-it-works">{t("landing.howItWorks")}</a>
          <a href="#off-ramp">{t("landing.offRamp")}</a>
          <a href="#developers">{t("landing.developers")}</a>
          <Link href="/settings">{t("landing.settings")}</Link>
          <Link href="/simulator">{t("landing.simulator")}</Link>
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            {t("landing.githubLink")}</a>
        </nav>
        <p className="muted">
          {t("landing.footerNote")}</p>
      </footer>
    </main>
  );
}
