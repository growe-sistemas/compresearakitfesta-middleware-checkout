import { z } from 'zod';
import { env } from '../../config/env.js';
import { upstreamRequest } from '../http/request.js';
import { UpstreamError, notConfigured } from '../vtex/errors.js';

/**
 * SintegraWS — porte de `clients/sintegra.ts`.
 *
 * No app VTEX IO o token estava HARDCODED na URL do fonte. Aqui vem de
 * `SINTEGRA_TOKEN`; sem ele a rota responde 503 em vez de vazar um 401 do
 * provedor. A URL nunca vai para o log (o token esta na query string) —
 * por isso o `logLabel` e so o nome do plugin.
 *
 * Token presente mas recusado pela SintegraWS tambem vira 503, com a mensagem
 * do provedor no corpo — ver `translateCredentialError`.
 */
const sintegraResponseSchema = z
  .object({
    /** `'0'` = sucesso. Qualquer outro valor e erro de negocio do provedor. */
    code: z.string().optional(),
    status: z.string().optional(),
    message: z.string().optional(),
  })
  .passthrough();

export type SintegraResponse = z.infer<typeof sintegraResponseSchema>;

export type SintegraPlugin = 'RF' | 'SN' | 'ST' | 'CPF';

function requireToken(): string {
  if (env.SINTEGRA_TOKEN === undefined) {
    throw notConfigured('Sintegra', ['SINTEGRA_TOKEN']);
  }
  return env.SINTEGRA_TOKEN;
}

/**
 * Codigo de erro do middleware para cada `code` de credencial do provedor.
 *
 * Sao os dois unicos valores que a SintegraWS usa no 401; qualquer outro cai
 * no `SINTEGRA_UNAUTHORIZED` generico.
 */
const CREDENTIAL_ERROR_CODES: Record<string, string> = {
  '3': 'SINTEGRA_INVALID_TOKEN',
  '4': 'SINTEGRA_NO_CREDITS',
};

/**
 * Traduz o 401 de credencial da SintegraWS preservando a mensagem do provedor.
 *
 * A SintegraWS responde **HTTP 401** — e nao 200 com `code`, como nos erros de
 * negocio — quando o problema e da CONTA, nao do documento consultado:
 *
 * | `code` | `message` |
 * | --- | --- |
 * | `3` | "Token invalido." |
 * | `4` | "Usuario nao contratou nenhum pacote de creditos." |
 *
 * Nesse caminho o `assertSintegraOk` das rotas nunca roda (o `upstreamRequest`
 * lanca antes de haver corpo para inspecionar) e o `mapUpstreamStatus` reduz
 * tudo a um 502 "SINTEGRA respondeu 401 em GET plugin=RF": a mensagem que diz
 * O QUE fazer ficava so no log, e os dois casos — token trocado e credito
 * esgotado — viravam a mesma resposta. Aqui cada um ganha codigo proprio e a
 * mensagem do provedor sobe para o corpo da resposta.
 *
 * Continua sendo `UpstreamError`, e de proposito: e o que faz o `runSource` de
 * `documents/cnpjSources.ts` degradar a fonte em vez de derrubar a consulta,
 * mantendo a `/corporate-data` de pe pela publica.cnpj.ws. Um `AppError` puro
 * ali seria tratado como erro de configuracao e subiria, quebrando o fluxo
 * novo junto com o legado.
 */
function translateCredentialError(error: unknown, plugin: SintegraPlugin): unknown {
  if (!(error instanceof UpstreamError) || error.upstreamStatus !== 401) return error;

  const parsed = sintegraResponseSchema.safeParse(
    ((): unknown => {
      try {
        return JSON.parse(error.upstreamBody ?? '');
      } catch {
        return null;
      }
    })(),
  );

  // Sem corpo legivel nao ha nada a repassar: o 502 original ja diz o que da
  // para dizer.
  if (!parsed.success) return error;

  const { code, message } = parsed.data;
  if (message === undefined || message === '') return error;

  return new UpstreamError(
    'SINTEGRA',
    // 503, nao 502: a consulta nao falhou por um problema do pedido, e sim
    // porque a integracao esta inutilizavel ate alguem agir na conta. Mesmo
    // status que `notConfigured` usa para credencial ausente.
    503,
    (code !== undefined ? CREDENTIAL_ERROR_CODES[code] : undefined) ?? 'SINTEGRA_UNAUTHORIZED',
    `SintegraWS recusou a credencial (plugin=${plugin}, code=${code ?? '?'}): ${message}`,
    {
      upstreamStatus: error.upstreamStatus,
      ...(error.upstreamBody !== undefined ? { upstreamBody: error.upstreamBody } : {}),
      // A mensagem acima foi escrita para quem chama ler — sem isso o
      // errorHandler a mascararia em producao, por ser 5xx de upstream.
      clientSafeMessage: true,
      cause: error,
    },
  );
}

async function query(
  plugin: SintegraPlugin,
  params: Record<string, string>,
): Promise<SintegraResponse> {
  const url = new URL(env.SINTEGRA_BASE_URL);
  url.searchParams.set('token', requireToken());
  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }
  url.searchParams.set('plugin', plugin);

  try {
    return await upstreamRequest({
      upstream: 'SINTEGRA',
      url: url.toString(),
      schema: sintegraResponseSchema,
      logLabel: `plugin=${plugin}`,
      // O plugin SN ja foi medido em 21s: o timeout padrao da VTEX (10s) cortaria
      // a consulta antes de ela responder.
      timeoutMs: env.SINTEGRA_TIMEOUT_MS,
    });
  } catch (error) {
    throw translateCredentialError(error, plugin);
  }
}

/** Consulta CNPJ na Receita Federal. */
export async function getCnpjFromRF(cnpj: string): Promise<SintegraResponse> {
  return query('RF', { cnpj });
}

/** Consulta CNPJ no Simples Nacional. */
export async function getCnpjFromSN(cnpj: string): Promise<SintegraResponse> {
  return query('SN', { cnpj });
}

/** Consulta CNPJ na Substituicao Tributaria. */
export async function getCnpjFromST(cnpj: string): Promise<SintegraResponse> {
  return query('ST', { cnpj });
}

/** Consulta CPF. `birthDate` so com digitos. */
export async function getCpf(cpf: string, birthDate: string): Promise<SintegraResponse> {
  return query('CPF', { cpf, 'data-nascimento': birthDate });
}
