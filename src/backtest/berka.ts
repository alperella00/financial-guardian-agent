import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Transaction } from '../mastra/lib/spending';

// Berka dataset (PKDD'99): real, anonymised transactions of a Czech bank, 1993-1998. CC0.
// Only money going out is kept. Counterparty and purpose identify repeated payments.
export async function loadBerka(path: string, wanted: (account: string) => boolean): Promise<Map<string, Transaction[]>> {
  const accounts = new Map<string, Transaction[]>();
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let header = true;
  for await (const line of lines) {
    if (header) {
      header = false;
      continue;
    }
    const f = line.replaceAll('"', '').split(';');
    const [, account, date, type, operation, amount, , purpose, bank, partner] = f as string[];
    if (type === 'PRIJEM' || !wanted(account!)) continue; // PRIJEM = money coming in
    const day = `19${date!.slice(0, 2)}-${date!.slice(2, 4)}-${date!.slice(4, 6)}`;
    const tx: Transaction = {
      amount: Number(amount),
      category: purpose?.trim() || operation || 'other',
      date: day,
      ...(partner ? { description: `${bank}-${partner}` } : {}),
    };
    (accounts.get(account!) ?? accounts.set(account!, []).get(account!)!).push(tx);
  }
  return accounts;
}
