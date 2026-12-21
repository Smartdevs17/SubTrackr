/** Receipt parser screen with staged rollout (issue #2406). */
import React, { useState } from 'react';
import {
  decideRollout,
  parseReceiptForCohort,
  type ParsedReceipt,
  type ReceiptParser,
  type RolloutConfig,
} from '../../../../../backend/prisma/receipt_parser';

export interface ReceiptParserScreenProps {
  readonly cohortKey: string;
  readonly config: RolloutConfig;
  readonly parser: ReceiptParser;
}

export default function ReceiptParserScreen({ cohortKey, config, parser }: ReceiptParserScreenProps) {
  const [raw, setRaw] = useState('');
  const [receipt, setReceipt] = useState<ParsedReceipt | null>(null);
  const decision = decideRollout(config, cohortKey);

  async function scan() {
    const result = await parseReceiptForCohort(parser, config, cohortKey, raw);
    setReceipt(result.receipt ?? null);
  }

  return (
    <main testID="receipt-parser-screen">
      {!decision.enabled ? (
        <p>Receipt scanning is not available for your account yet.</p>
      ) : (
        <>
          <input value={raw} onChange={(e) => setRaw(e.target.value)} placeholder="Paste receipt text" />
          <button onPress={scan}>Scan receipt</button>
          {receipt && <p>{receipt.merchant} — {receipt.total} {receipt.currency}</p>}
        </>
      )}
    </main>
  );
}
