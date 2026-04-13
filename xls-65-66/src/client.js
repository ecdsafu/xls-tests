import { Client } from "xrpl";

const DEVNET_WSS = "wss://s.devnet.rippletest.net:51233";

/**
 * Creates and connects an XRPL client to Devnet.
 * Caller is responsible for calling client.disconnect() when done.
 */
export async function createClient() {
  const client = new Client(DEVNET_WSS);
  await client.connect();
  console.log(`[client] Connected to ${DEVNET_WSS}`);
  return client;
}
