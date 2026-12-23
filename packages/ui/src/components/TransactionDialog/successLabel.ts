/**
 * What the success tick says for a request method. eth_sendTransaction answers with the hash once
 * the receipt is in, so it is confirmed; wallet_sendCalls answers when the bundler takes the batch,
 * before it is mined, so it is only submitted.
 */
export function transactionSuccessLabel(method: 'eth_sendTransaction' | 'wallet_sendCalls'): string {
  return method === 'eth_sendTransaction' ? 'Transaction confirmed' : 'Transaction submitted';
}
