import { createPublicClient, createWalletClient, erc20Abi, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { arcTestnet } from 'viem/chains'
import { ARC_CHAIN_ID, type ArcClient, type ArcClientFactory } from './arcTransfer.ts'

/**
 * The live Arc Testnet client, with viem. Loaded only by `spender consume --arc`; the tests drive
 * it through `createViemArcClientWith` with a fake RPC. The key becomes a local account here and
 * goes nowhere else: the wallet signs locally and sends the signed transaction. The transport
 * retries nothing (`retryCount: 0`), so one run is one send.
 *
 * The chain is viem's own `arcTestnet` definition (viem 2.58.8, id 5042002), not values from
 * memory. With a chain set, viem signs a local account's transaction with `chain.id` and does not
 * ask the RPC for the chain id again, so an RPC that changes its answer after `payGrant`'s check
 * cannot move the signature to another chain. Only the RPC URL comes from config.
 */
if (arcTestnet.id !== ARC_CHAIN_ID) throw new Error('viem arcTestnet is not chain 5042002')

export const createViemArcClientWith =
  (fetchFn?: typeof fetch): ArcClientFactory =>
  ({ rpcUrl, key }): ArcClient => {
    const transport = http(rpcUrl, { retryCount: 0, ...(fetchFn === undefined ? {} : { fetchFn }) })
    const publicClient = createPublicClient({ chain: arcTestnet, transport })
    const wallet = createWalletClient({ chain: arcTestnet, transport, account: privateKeyToAccount(key) })
    return {
      chainId: () => publicClient.getChainId(),
      symbol: (token) => publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'symbol' }),
      decimals: (token) => publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
      transfer: ({ token, to, amount }) =>
        wallet.writeContract({ address: token, abi: erc20Abi, functionName: 'transfer', args: [to, amount], chain: arcTestnet }),
      waitForReceipt: async ({ hash, timeoutMs }) => (await publicClient.waitForTransactionReceipt({ hash, timeout: timeoutMs })).status,
    }
  }

export const createViemArcClient: ArcClientFactory = createViemArcClientWith()
