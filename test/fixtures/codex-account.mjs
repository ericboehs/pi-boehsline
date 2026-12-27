import { fetchCodex } from '../../extensions/provider-usage/index.ts';

export function fakeRegistry(id = 'made-up-account') {
  const payload = { 'https://api.openai.com/auth': { chatgpt_account_id: id } };
  const apiKey = `fake.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.fake`;
  return { isUsingOAuth: () => true, getProviderAuth: async () => ({ auth: { apiKey } }), getProvider: () => undefined };
}

export async function codex(id) {
  const ctx = { modelRegistry: fakeRegistry(id) };
  const tasks = [];
  await fetchCodex(ctx, task => tasks.push(task));
  await Promise.allSettled(tasks.map(task => task()));
  return fetchCodex(ctx);
}
