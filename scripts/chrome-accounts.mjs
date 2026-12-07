/**
 * One-time setup: open a Google sign-in window for every account profile in
 * the MINO Chrome, so the user can sign each one in once.
 *
 *   node scripts/chrome-accounts.mjs            every account
 *   node scripts/chrome-accounts.mjs Calvary    just one
 *
 * Accounts and their profile folders: .mino/chrome-accounts.json.
 */

import { chromeAccounts, openInAccount } from '../bridge/cdp.mjs'

const wanted = process.argv.slice(2)
const names = wanted.length ? wanted : Object.keys(chromeAccounts())
const SIGN_IN = 'https://accounts.google.com/ServiceLogin?continue=https://mail.google.com/mail/'

for (const name of names) {
  try {
    const opened = await openInAccount(name, SIGN_IN)
    console.log(`opened ${opened.account}`)
  } catch (err) {
    console.log(`${name}: ${err.message}`)
  }
}
process.exit(0)
