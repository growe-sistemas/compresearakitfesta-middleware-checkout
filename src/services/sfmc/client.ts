import { z } from 'zod';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { upstreamRequest } from '../http/request.js';
import { notConfigured, UpstreamError } from '../vtex/errors.js';

/**
 * Salesforce Marketing Cloud — API Event (entrada de jornada + gravacao na
 * Data Extension).
 *
 * Pacote de API dedicado (Server-to-Server) criado so para o site Compre
 * Seara. Fonte: documento "API Event – Kit Festa Compre Seara (Dez/2026)".
 *
 * As credenciais vem de env (SFMC_*), como as demais integracoes externas.
 * Para trocar o secret, atualize o .env local e as variaveis do Render — nao
 * o fonte: o client_secret no codigo e barrado no push e fica no historico.
 */

/** Renova o token este tempo antes de expirar, para nao usar um token no limite. */
const TOKEN_SAFETY_MARGIN_MS = 60_000;

const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number(),
  rest_instance_url: z.string().optional(),
});

const eventResponseSchema = z
  .object({ eventInstanceId: z.string().optional() })
  .passthrough()
  .nullable();

interface SfmcConfig {
  authBaseUri: string;
  restBaseUri: string;
  clientId: string;
  clientSecret: string;
  accountId: string;
}

interface CachedToken {
  accessToken: string;
  restBaseUri: string;
  expiresAt: number;
}

let cachedToken: CachedToken | null = null;

const trimSlash = (url: string): string => url.replace(/\/+$/, '');

function requireConfig(): SfmcConfig {
  const {
    SFMC_AUTH_BASE_URI,
    SFMC_REST_BASE_URI,
    SFMC_CLIENT_ID,
    SFMC_CLIENT_SECRET,
    SFMC_ACCOUNT_ID,
  } = env;

  if (
    SFMC_AUTH_BASE_URI === undefined ||
    SFMC_REST_BASE_URI === undefined ||
    SFMC_CLIENT_ID === undefined ||
    SFMC_CLIENT_SECRET === undefined ||
    SFMC_ACCOUNT_ID === undefined
  ) {
    throw notConfigured('Marketing Cloud', [
      'SFMC_AUTH_BASE_URI',
      'SFMC_REST_BASE_URI',
      'SFMC_CLIENT_ID',
      'SFMC_CLIENT_SECRET',
      'SFMC_ACCOUNT_ID',
    ]);
  }

  return {
    authBaseUri: SFMC_AUTH_BASE_URI,
    restBaseUri: SFMC_REST_BASE_URI,
    clientId: SFMC_CLIENT_ID,
    clientSecret: SFMC_CLIENT_SECRET,
    accountId: SFMC_ACCOUNT_ID,
  };
}

async function getAccessToken(): Promise<CachedToken> {
  if (cachedToken !== null && cachedToken.expiresAt - TOKEN_SAFETY_MARGIN_MS > Date.now()) {
    return cachedToken;
  }

  const config = requireConfig();

  const token = await upstreamRequest({
    upstream: 'SFMC',
    url: `${config.authBaseUri}/v2/token`,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: {
      grant_type: 'client_credentials',
      client_id: config.clientId,
      client_secret: config.clientSecret,
      account_id: config.accountId,
    },
    schema: tokenSchema,
    logLabel: 'POST /v2/token',
  });

  cachedToken = {
    accessToken: token.access_token,
    restBaseUri: trimSlash(token.rest_instance_url ?? config.restBaseUri),
    expiresAt: Date.now() + token.expires_in * 1000,
  };

  return cachedToken;
}

export interface SfmcEvent {
  ContactKey: string;
  EventDefinitionKey: string;
  Data: Record<string, string | number | boolean>;
}

async function postEvent(token: CachedToken, event: SfmcEvent) {
  return upstreamRequest({
    upstream: 'SFMC',
    url: `${token.restBaseUri}/interaction/v1/events`,
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token.accessToken}`,
    },
    body: event,
    // Sem retry: o evento nao e idempotente (jornada aceita multiplas
    // entradas) e uma retentativa apos timeout poderia duplicar o contato.
    schema: eventResponseSchema,
    maxRetries: 0,
    logLabel: 'POST /interaction/v1/events',
  });
}

/** Dispara um API Event. Lanca `UpstreamError` se o Marketing Cloud recusar. */
export async function sendSfmcEvent(event: SfmcEvent): Promise<string | null> {
  let response;

  try {
    response = await postEvent(await getAccessToken(), event);
  } catch (error) {
    // Token revogado antes do previsto: renova e tenta uma unica vez.
    if (error instanceof UpstreamError && error.upstreamStatus === 401) {
      logger.warn('Token do Marketing Cloud recusado; renovando');
      cachedToken = null;
      response = await postEvent(await getAccessToken(), event);
    } else {
      throw error;
    }
  }

  return response?.eventInstanceId ?? null;
}
