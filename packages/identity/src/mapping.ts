/**
 * Proven account linking. An EVM address and a Substrate address are never treated as the same
 * owner unless both keys signed the same link statement naming both addresses.
 */
import { cryptoWaitReady, isEthereumAddress, signatureVerify } from "@polkadot/util-crypto";
import { eip191, normalizeAddress } from "./challenge.js";

export function linkStatement(
  substrate: string,
  evm: string,
  nonce: string,
  domain: string,
): string {
  return `${domain} account link\nSubstrate: ${normalizeAddress(substrate)}\nEVM: ${normalizeAddress(evm)}\nNonce: ${nonce}`;
}

export async function verifyLink(input: {
  substrate: string;
  evm: string;
  nonce: string;
  domain: string;
  substrateSignature: string;
  evmSignature: string;
}): Promise<boolean> {
  if (isEthereumAddress(input.substrate) || !isEthereumAddress(input.evm)) return false;
  await cryptoWaitReady();
  const msg = linkStatement(input.substrate, input.evm, input.nonce, input.domain);
  const ok = (m: string, s: string, a: string) => {
    try {
      return signatureVerify(m, s, a).isValid;
    } catch {
      return false;
    }
  };
  const sub =
    ok(msg, input.substrateSignature, input.substrate) ||
    ok(`<Bytes>${msg}</Bytes>`, input.substrateSignature, input.substrate);
  return (
    sub &&
    (ok(msg, input.evmSignature, input.evm) || ok(eip191(msg), input.evmSignature, input.evm))
  );
}
