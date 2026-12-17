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
    <div className="landing-demo card" aria-label="Demo payment stream">
      <div className="landing-demo-head">
        <div>
          <div className="landing-demo-name">Adaeze — Product Designer</div>
          <div className="muted">Monthly salary stream · USDC</div>
        </div>
        <span
          className={paused ? "landing-badge landing-badge-paused" : "landing-badge"}
        >
          {paused ? "Paused" : "Streaming"}
        </span>
      </div>
      <div className="landing-demo-label">Claimable right now</div>
      <div className="landing-demo-amount" aria-live="off">
        ${money(claimable, 4)}
      </div>
      <div className="muted">
        + ${DEMO_RATE.toFixed(6)} / second · ${money(DEMO_MONTHLY, 0)} / month
      </div>
      <dl className="landing-demo-stats">
        <div>
          <dt>Escrow funded</dt>
          <dd>${money(DEMO_MONTHLY)}</dd>
        </div>
        <div>
          <dt>Claimed so far</dt>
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
          Claim balance
        </button>
        <button
          type="button"
          className="landing-btn-secondary"
          aria-pressed={paused}
          onClick={() => setPaused((prev) => !prev)}
        >
          {paused ? "Resume stream" : "Pause stream"}
        </button>
      </div>
      <p className="muted">
        Demo stream — figures are illustrative. Watch it accrue, then claim.
      </p>
    </div>
  );
}

/** Salary-per-second simulator (illustrative arithmetic). */
function Simulator() {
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
      <label htmlFor="landing-sim-amount">Monthly amount</label>
      <p className="muted" id="landing-sim-help">
        Illustrative USDC amount, streamed evenly over a 30-day month.
      </p>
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
        ${money(monthly, 0)} <span className="muted">/ month</span>
      </div>
      <dl className="landing-sim-grid">
        <div>
          <dt>Per second</dt>
          <dd>${rate.toFixed(6)}</dd>
        </div>
        <div>
          <dt>Per hour</dt>
          <dd>${money(rate * 3600)}</dd>
        </div>
        <div>
          <dt>Per day</dt>
          <dd>${money(rate * 86400)}</dd>
        </div>
        <div>
          <dt>Per week</dt>
          <dd>${money(rate * 604800)}</dd>
        </div>
      </dl>
      <p>
        Accrued since you opened this page:{" "}
        <strong>${money(accrued, 4)}</strong> — at this rate, that balance
        would already be claimable. No waiting for the end of the month, no
        asking payroll for an advance.
      </p>
    </div>
  );
}

const USE_CASES = [
  {
    id: "payroll",
    label: "Payroll",
    heading: "Salary, without the payday cliff",
    body: "Employees earn continuously and claim when life demands it — school fees mid-month, an emergency on a Tuesday. Employers fund escrow once and skip the monthly payroll scramble.",
    points: [
      "Access earned pay any day, not just month-end",
      "Escrow funded up front builds trust with remote teams",
      "Cross-border teams paid in USDC on Stellar rails",
    ],
    example: "$3,200 / month accrues at $0.001234 per second. After one week, $746.67 is already claimable.",
  },
  {
    id: "vesting",
    label: "Vesting",
    heading: "Vesting that vests continuously",
    body: "Token and equity-style grants unlock second by second instead of in monthly or quarterly cliffs, with the full grant visibly escrowed from day one.",
    points: [
      "No cliff-edge unlock events to game or dread",
      "Pause and end terms enforced by the contract",
      "Recipients claim vested amounts whenever they like",
    ],
    example: "A 12-month grant is half claimable at month six — to the second, not to the nearest vesting date.",
  },
  {
    id: "subscriptions",
    label: "Subscriptions",
    heading: "Subscriptions you can stop mid-second",
    body: "Pay for services as you use them. A subscription stream accrues only while it runs, so cancelling stops the meter instantly — no unused prepaid month.",
    points: [
      "Providers get paid continuously, not in arrears",
      "Subscribers never prepay for time they don't use",
      "Top up escrow to keep a subscription running",
    ],
    example: "A $30 / month plan accrues about $0.0000116 per second; cancel on day ten and you've paid for ten days.",
  },
  {
    id: "contractors",
    label: "Contractors",
    heading: "Contractor pay with proof of funds",
    body: "Freelancers see the full contract value locked in escrow before starting, then claim as the work progresses instead of chasing invoices across borders.",
    points: [
      "Escrow proves the budget exists before work begins",
      "Claim partial earnings without renegotiating terms",
      "Settles on Stellar in seconds, anywhere",
    ],
    example: "A $5,000 project stream over 30 days makes roughly $166.67 claimable every day of the engagement.",
  },
] as const;

function UseCases() {
  const [active, setActive] = useState<(typeof USE_CASES)[number]["id"]>(
    "payroll"
  );
  const current = USE_CASES.find((c) => c.id === active) ?? USE_CASES[0];

  return (
    <div>
      <div className="landing-tabs" role="tablist" aria-label="Use cases">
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
            {c.label}
          </button>
        ))}
      </div>
      <div
        role="tabpanel"
        id={`landing-panel-${current.id}`}
        aria-labelledby={`landing-tab-${current.id}`}
        className="card"
      >
        <h3>{current.heading}</h3>
        <p>{current.body}</p>
        <ul>
          {current.points.map((point) => (
            <li key={point}>{point}</li>
          ))}
        </ul>
        <p className="muted">Illustrative stream: {current.example}</p>
      </div>
    </div>
  );
}

const FAQS = [
  {
    q: "What is a payment stream?",
    a: "Instead of one lump sum on payday, the full amount is locked in a contract up front and becomes claimable gradually — a little more every second. The recipient can withdraw the accrued portion at any time; the rest keeps vesting.",
  },
  {
    q: "Who holds the money while it streams?",
    a: "The stream's escrow contract on Soroban. streampay is non-custodial: the project never pools or controls user funds, and claims settle directly from the contract to the recipient's Stellar wallet.",
  },
  {
    q: "Can an employer pause or cancel a stream?",
    a: "Streams are created with agreed terms, and the contract enforces them — including pause and end conditions. Whatever has already accrued belongs to the recipient; unvested escrow follows the terms set at creation.",
  },
  {
    q: "Can I cash out to my bank account today?",
    a: "Not yet — anchor off-ramp is on the roadmap, clearly labelled as such. The design uses Stellar's SEP-24 standard so recipients will be able to withdraw accrued USDC through regulated anchors into local currency such as NGN. Coverage and fees will depend on each anchor and be shown before confirming.",
  },
  {
    q: "What does it cost?",
    a: "This page doesn't quote fees. Stellar network fees are typically a fraction of a cent, and any future anchor cash-out fees will be displayed up front in the flow — no surprises after the fact.",
  },
  {
    q: "How do I build with or contribute to streampay?",
    a: "Everything is open source on GitHub — contracts, SDKs, CLI and issues. Start at github.com/Neziahtech/streampay, pick an issue, and open a pull request.",
  },
] as const;

export default function LandingPage() {
  return (
    <main className="wrap landing">
      <header className="landing-nav">
        <span className="landing-logo">streampay</span>
        <nav aria-label="Landing page">
          <a href="#how-it-works">How it works</a>
          <a href="#off-ramp">Off-ramp</a>
          <a href="#use-cases">Use cases</a>
          <a href="#developers">Developers</a>
          <a href="#faq">FAQ</a>
          <Link href="/benchmarks">Benchmarks</Link>
          <Link href="/docs">API Docs</Link>
          <Link href="/listings">Browse</Link>
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            GitHub ↗
          </a>
        </nav>
      </header>

      <section className="landing-hero" aria-labelledby="landing-hero-title">
        <div>
          <div className="kicker mono">● Streaming payments on Stellar &amp; Soroban</div>
          <h1 id="landing-hero-title" className="landing-hero-title">
            Payroll that flows, not waits.
          </h1>
          <p className="landing-lede">
            streampay pays people continuously — salary, vesting and
            subscriptions accrue every second into a stream the recipient can
            claim at any moment. No more waiting for payday to access money
            already earned.
          </p>
          <div className="landing-cta-row">
            <WalletButton />
            <a
              className="landing-btn-link"
              href={GITHUB_URL}
              target="_blank"
              rel="noreferrer"
            >
              View on GitHub
            </a>
            <a className="landing-btn-link" href="#how-it-works">
              See how it works
            </a>
          </div>
          <p className="muted">
            Non-custodial by design. Employers fund escrow up front;
            recipients claim directly from the contract.
          </p>
        </div>
        <StreamDemoCard />
      </section>

      <section id="how-it-works" aria-labelledby="landing-how-title">
        <h2 id="landing-how-title">
          Fund once. It pays itself out, second by second.
        </h2>
        <p>
          A stream is a Soroban contract holding escrowed funds that vest to
          the recipient continuously over time. Three steps, no payroll run
          required.
        </p>
        <div className="landing-grid-3">
          <article className="card">
            <div className="landing-step">01</div>
            <h3>Employer funds escrow</h3>
            <p>
              The payer deposits the full amount — a month of salary, a
              vesting grant, a subscription period — into the stream contract
              up front. The money is visibly locked in before work begins.
              No IOUs, no “payroll is processing”.
            </p>
          </article>
          <article className="card">
            <div className="landing-step">02</div>
            <h3>Balance accrues per second</h3>
            <p>
              The recipient’s claimable balance grows continuously at the
              stream’s rate. Earned means earned — down to the second.
              Pause, top up or end a stream under the terms both sides
              agreed at creation.
            </p>
          </article>
          <article className="card">
            <div className="landing-step">03</div>
            <h3>Claim anytime</h3>
            <p>
              The recipient withdraws whatever has accrued, whenever they
              like — daily, weekly, or the moment rent is due. Claims settle
              on Stellar in seconds, directly to the recipient’s wallet.
            </p>
          </article>
        </div>
      </section>

      <section aria-labelledby="landing-sim-title">
        <h2 id="landing-sim-title">What does per-second pay actually look like?</h2>
        <p>
          Drag the slider. This is the same arithmetic a streampay contract
          runs — your salary, sliced into seconds.
        </p>
        <Simulator />
      </section>

      <section id="off-ramp" aria-labelledby="landing-offramp-title">
        <div className="kicker mono">Roadmap · In design</div>
        <h2 id="landing-offramp-title">Earn in USDC. Cash out in naira.</h2>
        <p>
          A stream that accrues dollars per second is elegant — but rent is
          paid in local currency. The next chapter for streampay is
          connecting streams to Stellar’s anchor network, so recipients can
          cash out accrued balance to a bank account or mobile money without
          leaving the flow.
        </p>
        <div className="landing-grid-3">
          <article className="card">
            <h3>Anchor-agnostic, standards-first</h3>
            <p>
              Built on SEP-24 hosted withdrawals and SEP-10 auth, so one
              integration works with any compliant anchor — no single
              partner lock-in.
            </p>
          </article>
          <article className="card">
            <h3>Anchors handle KYC and fiat</h3>
            <p>
              The regulated side — identity checks, bank rails, mobile money
              — stays with the anchor. streampay never custodies fiat.
            </p>
          </article>
          <article className="card">
            <h3>Auto-off-ramp rules</h3>
            <p>
              “When my balance hits $100, cash out 70% to NGN, keep 30% in
              USDC.” Threshold and split rules on a continuous stream.
            </p>
          </article>
        </div>
        <ol className="landing-route">
          <li>
            <strong>Stream accrues</strong> — USDC vesting per second
            (illustrative +$106.67/day at $3,200/month)
          </li>
          <li>
            <strong>Claim to wallet</strong> — recipient withdraws accrued
            balance anytime; settles in seconds
          </li>
          <li>
            <strong>Anchor off-ramp · SEP-24</strong> — anchor hosts KYC,
            pays out fiat (NGN · GHS · KES corridors via anchors)
          </li>
          <li>
            <strong>Bank or mobile money</strong> — local currency, ready to
            spend; fees shown before confirming
          </li>
        </ol>
        <p className="muted">
          Off-ramp is a design direction, not a live feature. Anchor
          coverage, currencies and fees will depend on each anchor and will
          be shown before any cash-out is confirmed.
        </p>
      </section>

      <section id="use-cases" aria-labelledby="landing-usecases-title">
        <h2 id="landing-usecases-title">One primitive, many kinds of pay.</h2>
        <p>Any payment that happens over time can be a stream. Pick a scenario:</p>
        <UseCases />
      </section>

      <section id="developers" aria-labelledby="landing-dev-title">
        <h2 id="landing-dev-title">Build on streams, not batches.</h2>
        <p>
          streampay is open source: Soroban contracts, SDKs and a CLI,
          developed in the open on GitHub. Create streams, read claimable
          balances and settle claims from your own app.
        </p>
        <div className="landing-grid-3">
          <article className="card">
            <h3>Soroban contracts</h3>
            <p>Escrow, accrual and claims enforced on-chain — auditable by anyone.</p>
          </article>
          <article className="card">
            <h3>SDKs &amp; CLI</h3>
            <p>Typed clients for creating and managing streams from your stack.</p>
          </article>
          <article className="card">
            <h3>Open contribution</h3>
            <p>Issues, reviews and roadmap live in the repo — contributors welcome.</p>
          </article>
        </div>
        <pre className="landing-code" aria-label="Illustrative SDK example">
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
          Snippet is a design illustration of the developer experience, not a
          copy-paste integration. Current SDKs and examples are in the{" "}
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            GitHub repo
          </a>
          .
        </p>
      </section>

      <section aria-labelledby="landing-trust-title">
        <h2 id="landing-trust-title">
          Your money, held by a contract — not a company.
        </h2>
        <p>
          Streaming only works if both sides can verify the deal. streampay
          is built so they can.
        </p>
        <div className="landing-grid-3">
          <article className="card">
            <h3>Non-custodial</h3>
            <p>
              Funds sit in the stream’s escrow contract, not in a streampay
              account. Recipients claim directly on-chain; there is no
              pooled balance to freeze or lose.
            </p>
          </article>
          <article className="card">
            <h3>Soroban contracts</h3>
            <p>
              Accrual, pause and claim rules are enforced by smart contracts
              on Stellar’s Soroban platform — the same rules for every
              stream, visible to everyone.
            </p>
          </article>
          <article className="card">
            <h3>Open source</h3>
            <p>
              Contracts, SDKs and this roadmap are developed in public. Read
              the code, follow the reviews, and hold the project to its
              claims.
            </p>
          </article>
        </div>
      </section>

      <section aria-labelledby="landing-roadmap-title">
        <h2 id="landing-roadmap-title">What exists, what’s next.</h2>
        <p>
          Honest labels: streaming is the core being built now; cash-out is
          the direction it grows into.
        </p>
        <div className="landing-grid-3">
          <article className="card">
            <h3>Now — Core streaming</h3>
            <ul>
              <li>Per-second streams with escrow on Soroban</li>
              <li>Claim, pause and top-up flows</li>
              <li>SDKs, CLI and contributor tooling</li>
            </ul>
          </article>
          <article className="card">
            <h3>Next — Anchor off-ramp</h3>
            <ul>
              <li>SEP-1 anchor discovery &amp; registry</li>
              <li>SEP-10 auth + SEP-24 hosted withdrawal</li>
              <li>Cash-out status tracking in history</li>
            </ul>
          </article>
          <article className="card">
            <h3>Later — Streaming money, automated</h3>
            <ul>
              <li>Auto-off-ramp threshold &amp; split rules</li>
              <li>Quote comparison across anchors</li>
              <li>Payroll templates: vesting, milestones, bonuses</li>
            </ul>
          </article>
        </div>
      </section>

      <section id="faq" aria-labelledby="landing-faq-title">
        <h2 id="landing-faq-title">Questions, answered straight.</h2>
        {FAQS.map((faq) => (
          <details key={faq.q} className="card landing-faq">
            <summary>{faq.q}</summary>
            <p>{faq.a}</p>
          </details>
        ))}
      </section>

      <section className="landing-final" aria-labelledby="landing-final-title">
        <h2 id="landing-final-title">Money should move at the speed of work.</h2>
        <p>
          Follow the build, read the contracts, or pick up an issue and help
          shape streaming payments on Stellar.
        </p>
        <div className="landing-cta-row">
          <WalletButton />
          <a
            className="landing-btn-link"
            href={GITHUB_URL}
            target="_blank"
            rel="noreferrer"
          >
            View on GitHub
          </a>
          <a className="landing-btn-link" href="#how-it-works">
            How it works
          </a>
        </div>
      </section>

      <footer className="landing-footer">
        <div>
          <strong>streampay</strong>
          <p className="muted">Streaming payments on Stellar &amp; Soroban.</p>
        </div>
        <nav aria-label="Footer">
          <a href="#how-it-works">How it works</a>
          <a href="#off-ramp">Off-ramp</a>
          <a href="#developers">Developers</a>
          <Link href="/settings">Settings</Link>
          <Link href="/simulator">Simulator</Link>
          <a href={GITHUB_URL} target="_blank" rel="noreferrer">
            GitHub ↗
          </a>
        </nav>
        <p className="muted">
          All amounts, rates and the demo stream are illustrative
          placeholders — not live network figures. Off-ramp and
          auto-off-ramp are roadmap items, not live features.
        </p>
      </footer>
    </main>
  );
}
