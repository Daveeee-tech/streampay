# @streampay/react

React 19 hooks and wallet provider for the typed StreamPay SDK.

## Claim all with chunk progress

`useClaimAll(recipient)` pages `recipient_streams`, then submits
`withdraw_many` in chunks of at most 20 streams, exposing progress,
per-chunk results, and resumability after a failure. Chunk contents are
fixed at plan time, even if the recipient's stream list changes while
claiming. The client must be constructed with `adminContractId`, since
`withdraw_many` is an admin-contract method.

```tsx
import { useClaimAll } from "@streampay/react";

function ClaimAllButton({ recipient }: { recipient: string }) {
  const claim = useClaimAll(recipient);
  return (
    <section>
      <p>
        {claim.status} · chunk {claim.chunkIndex}/{claim.chunkCount} ·
        claimed {String(claim.claimedTotal)}
      </p>
      <progress value={claim.chunkIndex} max={Math.max(claim.chunkCount, 1)} />
      <button disabled={claim.pending} onClick={() => void claim.claimAll()}>
        Claim all
      </button>
      <button disabled={!claim.pending} onClick={() => claim.cancel()}>
        Cancel
      </button>
      {claim.status === "partial" && (
        <button onClick={() => void claim.resume()}>
          Resume ({claim.failedIds.length} streams left)
        </button>
      )}
      {claim.error && <p role="alert">{claim.error.message}</p>}
    </section>
  );
}
```

State machine: `idle → planning → claiming → done | partial | error`
(`cancelled` when `cancel()` stops the run between chunks). A chunk
failure leaves completed chunks claimed and exposes `failedIds`;
`resume()` retries only the remaining chunks without re-claiming
completed ones. An empty recipient resolves to `done` with zero totals
and no transactions. Double invocation (strict mode, double click) is
guarded to a single run, and unmounting mid-flight causes no state
updates. Per-stream outcomes are available on `claim.chunks[i].entries`.
