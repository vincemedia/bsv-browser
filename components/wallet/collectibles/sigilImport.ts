import { Beef, Hash, PublicKey, Utils, type WalletInterface } from '@bsv/sdk'
import { RECEIVED_BASKET } from '@bsv/expo-wallet-toolbox/core/collectibles/collectiblesModel'
import { RECEIVE_LABEL } from '@bsv/expo-wallet-toolbox/core/collectibles/collectiblesWallet'
import {
  contractFor,
  parseSigil,
  SIGIL_PROTOCOL,
  isSigilValue,
  transferredContract
} from '@bsv/expo-wallet-toolbox/core/collectibles/sigil'
import { parseWocBeefBody, wocConfigFor, wocFetch } from '@bsv/expo-wallet-toolbox/core/pay/rails/address'
import type { AppChain } from '@bsv/expo-wallet-toolbox/core/networks'

// A stable key separate from the payment address. Wallet address sweeps only find plain P2PKH.
const key = { protocolID: SIGIL_PROTOCOL, keyID: 'receive 1', counterparty: 'self' }
type Wallet = Pick<WalletInterface, 'getPublicKey' | 'internalizeAction'>

async function ownerKey(wallet: Wallet, originator: string) {
  const { publicKey } = await wallet.getPublicKey({ ...key, forSelf: true }, originator)
  return PublicKey.fromString(publicKey)
}

export async function sigilAddress(wallet: Wallet, originator: string, chain: AppChain) {
  return (await ownerKey(wallet, originator)).toAddress(chain === 'main' ? 'mainnet' : 'testnet')
}

// A transaction may include many buyers. Only insert a matching, unspent output,
// never a wallet payment. Accept an explicit index for multi-token purchases.
export async function importSigil(wallet: Wallet, originator: string, chain: AppChain, location: string | { contract: string; number: number }) {
  const token = typeof location === 'string' ? null : location
  if (token) {
    if (chain !== 'main' || !/^[a-f0-9]{64}$/.test(token.contract) || !Number.isSafeInteger(token.number) || token.number < 0) {
      throw new Error('Invalid token.')
    }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 12000)
    try {
      const response = await fetch(`https://api.twetch.com/v1/tokens/${token.contract}/${token.number}/provenance`, {
        credentials: 'omit', redirect: 'error', signal: controller.signal
      })
      const record = response.ok && await response.json()
      if (record?.events?.[0]?.kind !== 'mint' || typeof record.currentOutpoint !== 'string') throw new Error('Unknown Sigil.')
      location = record.currentOutpoint
    } finally {
      clearTimeout(timeout)
    }
  }
  if (typeof location !== 'string') throw new Error('Missing outpoint.')
  const match = /^([a-f0-9]{64})(?:[.:_](\d{1,10}))?$/i.exec(location.trim())
  const woc = wocConfigFor(chain)
  if (!match || !woc) throw new Error('Invalid transaction or network.')
  const txid = match[1].toLowerCase()
  const base = `${woc.apiBase}/v1/bsv/${woc.segment}`
  const response = await wocFetch(woc, `${base}/tx/${txid}/beef`)
  const bytes = parseWocBeefBody({ ok: response.ok, text: await response.text() })
  if (!bytes) throw new Error('Transaction unavailable.')
  const beef = new Beef()
  beef.mergeBeef(bytes)
  const tx = beef.findAtomicTransaction(txid)
  if (!tx || tx.id('hex') !== txid) throw new Error('Wrong transaction.')
  const owner = Utils.toHex((await ownerKey(wallet, originator)).toHash() as number[])
  const matches = tx.outputs.flatMap((out, index) => {
    if (!isSigilValue(out.satoshis) || (match[2] && Number(match[2]) !== index)) return []
    const sigil = parseSigil(out.lockingScript.toHex())
    return sigil?.pubKeyHash === owner ? [{ index, sigil }] : []
  })
  if (matches.length !== 1) throw new Error('Specify one output owned by this wallet.')
  const [{ index, sigil }] = matches
  const contractId = token ? contractFor(sigil.contractHash, token.contract) : transferredContract(tx, sigil.contractHash)
  if (token && (contractId !== token.contract || sigil.number !== token.number)) throw new Error('Sigil does not match the selected token.')
  if (!contractId) throw new Error('Missing collection ID.')
  const hash = Utils.toHex(Hash.sha256(tx.outputs[index].lockingScript.toBinary()).reverse())
  const status = await wocFetch(woc, `${base}/script/${hash}/unspent/all`)
  const list = status.ok && (await status.json()).result
  if (
    !Array.isArray(list) ||
    !list.some(row => row?.tx_hash === txid && row.tx_pos === index && row.isSpentInMempoolTx === false)
  ) {
    throw new Error('Output unavailable or already spent.')
  }
  const result = await wallet.internalizeAction(
    {
      tx: tx.toAtomicBEEF(),
      outputs: [
        {
          outputIndex: index,
          protocol: 'basket insertion',
          insertionRemittance: {
            basket: RECEIVED_BASKET,
            customInstructions: JSON.stringify({ ...key, contractId }),
            tags: ['received', 'sigil']
          }
        }
      ],
      description: 'Received a Sigil collectible',
      labels: [RECEIVE_LABEL]
    },
    originator
  )
  if (!result.accepted) throw new Error('Wallet declined the output.')
}

// Public catalogue only. Never send the wallet's address or identifier to Twetch.
export async function twetchCollections(signal: AbortSignal) {
  const collections = new Map<string, string>()
  let cursor = ''
  for (let page = 0; page < 20; page++) {
    const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : ''
    const response = await fetch('https://api.twetch.com/v1/market/collections' + query, {
      credentials: 'omit', redirect: 'error', signal
    })
    if (!response.ok) throw new Error('Catalogue unavailable.')
    const { data, nextCursor } = await response.json()
    if (!Array.isArray(data)) throw new Error('Invalid catalogue.')
    for (const row of data) {
      if (typeof row?.name === 'string' && row.name.trim() && /^[a-f0-9]{64}$/.test(row.contractAddress)) {
        collections.set(row.contractAddress, row.name.trim())
      }
    }
    if (!nextCursor && collections.size) return Array.from(collections, ([id, name]) => ({ id, name }))
    if (!nextCursor || typeof nextCursor !== 'string' || nextCursor === cursor) break
    cursor = nextCursor
  }
  throw new Error('Incomplete catalogue.')
}
