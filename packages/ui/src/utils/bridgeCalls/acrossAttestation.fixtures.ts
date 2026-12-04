import type { BridgeCall } from './view';

type Token = { chainId: string; token: string };
export type AcrossQuoteFixture = {
  calls: (BridgeCall & { data: string; value: string })[];
  attestation: {
    scheme: string;
    signer: string;
    signature: string;
    typedData: {
      types: Record<string, { name: string; type: string }[]>;
      primaryType: string;
      domain: { name: string; version: string; chainId: number; verifyingContract: string };
      message: {
        orderId: string;
        issuedAt: string;
        expiresAt: string;
        originValidUntil: string;
        origin: { token: Token; amount: string; depositor: string };
        destination: { token: Token; recipient: string; minAmount: string; actions: unknown[] };
        refundPolicy: { recipient: string; tokens: Token[] };
        funding: {
          caller: string;
          approvals: { chainId: string; token: string; spender: string; amount: string; index: string }[];
          transactions: { chainId: string; to: string; value: string; data: string; index: string }[];
          messages: unknown[];
        };
      };
    };
  };
};

// Live Across API v1 quotes (2026-12-04) as the proxy's move-asset quote returns them, attestation included.
// Each attestation is as Across sent it; the calls are the quote's transactions as the wallet receives them.
export const ACROSS_QUOTE_DEPOSITOR = '0x1111111111111111111111111111111111111111' as const;
// Between the last issuedAt and the first expiresAt of the quotes below.
export const ACROSS_QUOTES_LIVE_AT = Date.UTC(2026, 11, 4, 15, 0);

export const ACROSS_ATTESTED_QUOTES: Record<'erc20' | 'native' | 'robinhood', AcrossQuoteFixture> = {
  erc20: {
    calls: [
      {
        chainId: 8453,
        to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        value: '0',
        data: '0x095ea7b3000000000000000000000000c3c54deb984e847949cb0400e0bada8103e1f0690000000000000000000000000000000000000000000000000000000000989680',
      },
      {
        chainId: 8453,
        to: '0xc3c54deb984e847949cb0400e0bada8103e1f069',
        value: '0',
        data: '0x1e04ce08aba4c5e6d6062eadcd7cfb3e8e49e18c33c9d6dad500c5c73b980c50086baec5000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000000000000989680',
      },
    ],
    attestation: {
      scheme: 'eip712',
      signer: '0x4115BD0fCb3d8909aB6359fF89091b7EaF56d4fe',
      typedData: {
        types: {
          Quote: [
            { name: 'orderId', type: 'bytes32' },
            { name: 'issuedAt', type: 'uint64' },
            { name: 'expiresAt', type: 'uint64' },
            { name: 'originValidUntil', type: 'uint64' },
            { name: 'origin', type: 'Origin' },
            { name: 'destination', type: 'Destination' },
            { name: 'refundPolicy', type: 'RefundPolicy' },
            { name: 'funding', type: 'Funding' },
          ],
          Token: [
            { name: 'chainId', type: 'uint256' },
            { name: 'token', type: 'bytes32' },
          ],
          Origin: [
            { name: 'token', type: 'Token' },
            { name: 'amount', type: 'uint256' },
            { name: 'depositor', type: 'bytes32' },
          ],
          Destination: [
            { name: 'token', type: 'Token' },
            { name: 'recipient', type: 'bytes32' },
            { name: 'minAmount', type: 'uint256' },
            { name: 'actions', type: 'RequestedAction[]' },
          ],
          RequestedAction: [
            { name: 'target', type: 'address' },
            { name: 'functionSignature', type: 'string' },
            { name: 'args', type: 'bytes' },
            { name: 'value', type: 'uint256' },
            { name: 'allowFailure', type: 'bool' },
            { name: 'substitutions', type: 'BalanceSubstitution[]' },
          ],
          BalanceSubstitution: [
            { name: 'token', type: 'address' },
            { name: 'balanceOwner', type: 'address' },
            { name: 'bps', type: 'uint16' },
            { name: 'appliesToValue', type: 'bool' },
            { name: 'calldataOffset', type: 'uint256' },
          ],
          RefundPolicy: [
            { name: 'recipient', type: 'bytes32' },
            { name: 'tokens', type: 'Token[]' },
          ],
          Funding: [
            { name: 'caller', type: 'bytes32' },
            { name: 'approvals', type: 'Approval[]' },
            { name: 'transactions', type: 'Transaction[]' },
            { name: 'messages', type: 'SignedMessage[]' },
          ],
          SignedMessage: [
            { name: 'chainId', type: 'uint256' },
            { name: 'digest', type: 'bytes32' },
            { name: 'index', type: 'uint256' },
          ],
          Approval: [
            { name: 'chainId', type: 'uint256' },
            { name: 'token', type: 'bytes32' },
            { name: 'spender', type: 'bytes32' },
            { name: 'amount', type: 'uint256' },
            { name: 'index', type: 'uint256' },
          ],
          Transaction: [
            { name: 'chainId', type: 'uint256' },
            { name: 'to', type: 'bytes32' },
            { name: 'value', type: 'uint256' },
            { name: 'data', type: 'bytes' },
            { name: 'index', type: 'uint256' },
          ],
        },
        primaryType: 'Quote',
        domain: {
          name: 'Across Quote',
          version: '3',
          chainId: 8453,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        message: {
          orderId: '0xaba4c5e6d6062eadcd7cfb3e8e49e18c33c9d6dad500c5c73b980c50086baec5',
          issuedAt: '1796396244',
          expiresAt: '1796398644',
          originValidUntil: '1796399244',
          origin: {
            token: { chainId: '8453', token: '0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
            amount: '10000000',
            depositor: '0x0000000000000000000000001111111111111111111111111111111111111111',
          },
          destination: {
            token: { chainId: '42161', token: '0x000000000000000000000000af88d065e77c8cc2239327c5edb3a432268e5831' },
            recipient: '0x0000000000000000000000001111111111111111111111111111111111111111',
            minAmount: '9890034',
            actions: [],
          },
          refundPolicy: { recipient: '0x0000000000000000000000000000000000000000000000000000000000000000', tokens: [] },
          funding: {
            caller: '0x0000000000000000000000001111111111111111111111111111111111111111',
            approvals: [
              {
                chainId: '8453',
                token: '0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                spender: '0x000000000000000000000000c3c54deb984e847949cb0400e0bada8103e1f069',
                amount: '10000000',
                index: '0',
              },
            ],
            transactions: [
              {
                chainId: '8453',
                to: '0x000000000000000000000000c3c54deb984e847949cb0400e0bada8103e1f069',
                value: '0',
                data: '0x1e04ce08aba4c5e6d6062eadcd7cfb3e8e49e18c33c9d6dad500c5c73b980c50086baec5000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000000000000989680',
                index: '1',
              },
            ],
            messages: [],
          },
        },
      },
      signature:
        '0x31318bd0c881487ccbc6642698164fd73d2609c954859f59ee8f22fe44dc61164c7edb54b2442adf4a056eb503d103b616344739aa700a7536d0d09a88f8fa211b',
    },
  },
  native: {
    calls: [
      {
        chainId: 8453,
        to: '0xc3c54deb984e847949cb0400e0bada8103e1f069',
        value: '5000000000000000',
        data: '0x1e04ce0886d27127c5b31402ed3ac41685c712b75dda7e459c3cc28c2825a379a9a80ae300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
      },
    ],
    attestation: {
      scheme: 'eip712',
      signer: '0x4115BD0fCb3d8909aB6359fF89091b7EaF56d4fe',
      typedData: {
        types: {
          Quote: [
            { name: 'orderId', type: 'bytes32' },
            { name: 'issuedAt', type: 'uint64' },
            { name: 'expiresAt', type: 'uint64' },
            { name: 'originValidUntil', type: 'uint64' },
            { name: 'origin', type: 'Origin' },
            { name: 'destination', type: 'Destination' },
            { name: 'refundPolicy', type: 'RefundPolicy' },
            { name: 'funding', type: 'Funding' },
          ],
          Token: [
            { name: 'chainId', type: 'uint256' },
            { name: 'token', type: 'bytes32' },
          ],
          Origin: [
            { name: 'token', type: 'Token' },
            { name: 'amount', type: 'uint256' },
            { name: 'depositor', type: 'bytes32' },
          ],
          Destination: [
            { name: 'token', type: 'Token' },
            { name: 'recipient', type: 'bytes32' },
            { name: 'minAmount', type: 'uint256' },
            { name: 'actions', type: 'RequestedAction[]' },
          ],
          RequestedAction: [
            { name: 'target', type: 'address' },
            { name: 'functionSignature', type: 'string' },
            { name: 'args', type: 'bytes' },
            { name: 'value', type: 'uint256' },
            { name: 'allowFailure', type: 'bool' },
            { name: 'substitutions', type: 'BalanceSubstitution[]' },
          ],
          BalanceSubstitution: [
            { name: 'token', type: 'address' },
            { name: 'balanceOwner', type: 'address' },
            { name: 'bps', type: 'uint16' },
            { name: 'appliesToValue', type: 'bool' },
            { name: 'calldataOffset', type: 'uint256' },
          ],
          RefundPolicy: [
            { name: 'recipient', type: 'bytes32' },
            { name: 'tokens', type: 'Token[]' },
          ],
          Funding: [
            { name: 'caller', type: 'bytes32' },
            { name: 'approvals', type: 'Approval[]' },
            { name: 'transactions', type: 'Transaction[]' },
            { name: 'messages', type: 'SignedMessage[]' },
          ],
          SignedMessage: [
            { name: 'chainId', type: 'uint256' },
            { name: 'digest', type: 'bytes32' },
            { name: 'index', type: 'uint256' },
          ],
          Approval: [
            { name: 'chainId', type: 'uint256' },
            { name: 'token', type: 'bytes32' },
            { name: 'spender', type: 'bytes32' },
            { name: 'amount', type: 'uint256' },
            { name: 'index', type: 'uint256' },
          ],
          Transaction: [
            { name: 'chainId', type: 'uint256' },
            { name: 'to', type: 'bytes32' },
            { name: 'value', type: 'uint256' },
            { name: 'data', type: 'bytes' },
            { name: 'index', type: 'uint256' },
          ],
        },
        primaryType: 'Quote',
        domain: {
          name: 'Across Quote',
          version: '3',
          chainId: 8453,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        message: {
          orderId: '0x86d27127c5b31402ed3ac41685c712b75dda7e459c3cc28c2825a379a9a80ae3',
          issuedAt: '1796396244',
          expiresAt: '1796398644',
          originValidUntil: '1796399240',
          origin: {
            token: { chainId: '8453', token: '0x0000000000000000000000000000000000000000000000000000000000000000' },
            amount: '5000000000000000',
            depositor: '0x0000000000000000000000001111111111111111111111111111111111111111',
          },
          destination: {
            token: { chainId: '42161', token: '0x0000000000000000000000000000000000000000000000000000000000000000' },
            recipient: '0x0000000000000000000000001111111111111111111111111111111111111111',
            minAmount: '4960230475872650',
            actions: [],
          },
          refundPolicy: {
            recipient: '0x0000000000000000000000001111111111111111111111111111111111111111',
            tokens: [
              { chainId: '8453', token: '0x0000000000000000000000000000000000000000000000000000000000000000' },
              { chainId: '8453', token: '0x0000000000000000000000004200000000000000000000000000000000000006' },
            ],
          },
          funding: {
            caller: '0x0000000000000000000000001111111111111111111111111111111111111111',
            approvals: [],
            transactions: [
              {
                chainId: '8453',
                to: '0x000000000000000000000000c3c54deb984e847949cb0400e0bada8103e1f069',
                value: '5000000000000000',
                data: '0x1e04ce0886d27127c5b31402ed3ac41685c712b75dda7e459c3cc28c2825a379a9a80ae300000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
                index: '0',
              },
            ],
            messages: [],
          },
        },
      },
      signature:
        '0x479479002b599d3c472e425dbfdb2b9b403c5cb225f40fa0537604d25d37315c1e483603a702bf0bac785bb10c6f0c952be70cecc6b1575693be18e171860a121b',
    },
  },
  robinhood: {
    calls: [
      {
        chainId: 8453,
        to: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
        value: '0',
        data: '0x095ea7b3000000000000000000000000c3c54deb984e847949cb0400e0bada8103e1f0690000000000000000000000000000000000000000000000000000000002faf080',
      },
      {
        chainId: 8453,
        to: '0xc3c54deb984e847949cb0400e0bada8103e1f069',
        value: '0',
        data: '0x1e04ce0869166ecfcce3d271d44c470bff1d8330ea7ff3af2e468690984b03edbe41f35e000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000000000002faf080',
      },
    ],
    attestation: {
      scheme: 'eip712',
      signer: '0x4115BD0fCb3d8909aB6359fF89091b7EaF56d4fe',
      typedData: {
        types: {
          Quote: [
            { name: 'orderId', type: 'bytes32' },
            { name: 'issuedAt', type: 'uint64' },
            { name: 'expiresAt', type: 'uint64' },
            { name: 'originValidUntil', type: 'uint64' },
            { name: 'origin', type: 'Origin' },
            { name: 'destination', type: 'Destination' },
            { name: 'refundPolicy', type: 'RefundPolicy' },
            { name: 'funding', type: 'Funding' },
          ],
          Token: [
            { name: 'chainId', type: 'uint256' },
            { name: 'token', type: 'bytes32' },
          ],
          Origin: [
            { name: 'token', type: 'Token' },
            { name: 'amount', type: 'uint256' },
            { name: 'depositor', type: 'bytes32' },
          ],
          Destination: [
            { name: 'token', type: 'Token' },
            { name: 'recipient', type: 'bytes32' },
            { name: 'minAmount', type: 'uint256' },
            { name: 'actions', type: 'RequestedAction[]' },
          ],
          RequestedAction: [
            { name: 'target', type: 'address' },
            { name: 'functionSignature', type: 'string' },
            { name: 'args', type: 'bytes' },
            { name: 'value', type: 'uint256' },
            { name: 'allowFailure', type: 'bool' },
            { name: 'substitutions', type: 'BalanceSubstitution[]' },
          ],
          BalanceSubstitution: [
            { name: 'token', type: 'address' },
            { name: 'balanceOwner', type: 'address' },
            { name: 'bps', type: 'uint16' },
            { name: 'appliesToValue', type: 'bool' },
            { name: 'calldataOffset', type: 'uint256' },
          ],
          RefundPolicy: [
            { name: 'recipient', type: 'bytes32' },
            { name: 'tokens', type: 'Token[]' },
          ],
          Funding: [
            { name: 'caller', type: 'bytes32' },
            { name: 'approvals', type: 'Approval[]' },
            { name: 'transactions', type: 'Transaction[]' },
            { name: 'messages', type: 'SignedMessage[]' },
          ],
          SignedMessage: [
            { name: 'chainId', type: 'uint256' },
            { name: 'digest', type: 'bytes32' },
            { name: 'index', type: 'uint256' },
          ],
          Approval: [
            { name: 'chainId', type: 'uint256' },
            { name: 'token', type: 'bytes32' },
            { name: 'spender', type: 'bytes32' },
            { name: 'amount', type: 'uint256' },
            { name: 'index', type: 'uint256' },
          ],
          Transaction: [
            { name: 'chainId', type: 'uint256' },
            { name: 'to', type: 'bytes32' },
            { name: 'value', type: 'uint256' },
            { name: 'data', type: 'bytes' },
            { name: 'index', type: 'uint256' },
          ],
        },
        primaryType: 'Quote',
        domain: {
          name: 'Across Quote',
          version: '3',
          chainId: 8453,
          verifyingContract: '0x0000000000000000000000000000000000000000',
        },
        message: {
          orderId: '0x69166ecfcce3d271d44c470bff1d8330ea7ff3af2e468690984b03edbe41f35e',
          issuedAt: '1796396246',
          expiresAt: '1796398646',
          originValidUntil: '1796399242',
          origin: {
            token: { chainId: '8453', token: '0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
            amount: '50000000',
            depositor: '0x0000000000000000000000001111111111111111111111111111111111111111',
          },
          destination: {
            token: { chainId: '4663', token: '0x000000000000000000000000d0601ce157db5bdc3162bbac2a2c8af5320d9eec' },
            recipient: '0x0000000000000000000000001111111111111111111111111111111111111111',
            minAmount: '334811360978098553',
            actions: [],
          },
          refundPolicy: {
            recipient: '0x0000000000000000000000001111111111111111111111111111111111111111',
            tokens: [{ chainId: '8453', token: '0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913' }],
          },
          funding: {
            caller: '0x0000000000000000000000001111111111111111111111111111111111111111',
            approvals: [
              {
                chainId: '8453',
                token: '0x000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913',
                spender: '0x000000000000000000000000c3c54deb984e847949cb0400e0bada8103e1f069',
                amount: '50000000',
                index: '0',
              },
            ],
            transactions: [
              {
                chainId: '8453',
                to: '0x000000000000000000000000c3c54deb984e847949cb0400e0bada8103e1f069',
                value: '0',
                data: '0x1e04ce0869166ecfcce3d271d44c470bff1d8330ea7ff3af2e468690984b03edbe41f35e000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda029130000000000000000000000000000000000000000000000000000000002faf080',
                index: '1',
              },
            ],
            messages: [],
          },
        },
      },
      signature:
        '0x7a4c26b0db008fae9a19ab93bfcecdf36641e894dfef4cbf9b9f3480c4b0dd133a15cf81f657d17e4d72dc5fcb95ce20069a762d17765b95cbce7bb6d5ce147b1b',
    },
  },
};
