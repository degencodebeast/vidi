import { REQUEST_FORM } from './requestCommand.ts'

export function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
}

export const refusalText = {
  badFormat: `Refused: bad format. Use: ${REQUEST_FORM}`,
  notRequester: 'Refused: only allowlisted requesters can post requests.',
  overCap: ({ amount, cap }: { amount: string; cap: string }) => `Refused: ${amount} is over the cap of ${cap}.`,
} as const
