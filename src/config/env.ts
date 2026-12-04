import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

// Carrega o .env ANTES de validar. Nao sobrescreve variavel ja definida no
// ambiente, entao no Render (onde nao ha .env) isso e um no-op e as variaveis
// do dashboard continuam mandando.
loadDotenv();

/**
 * Schema das variaveis de ambiente. Validado uma unica vez no boot:
 * se faltar (ou vier invalida) qualquer credencial, o processo morre
 * antes de subir o servidor.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z
    .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    .default('info'),

  // Credenciais VTEX
  VTEX_APPKEY: z.string().min(1, 'VTEX_APPKEY e obrigatoria'),
  VTEX_APPTOKEN: z.string().min(1, 'VTEX_APPTOKEN e obrigatoria'),
  VTEX_ACCOUNT: z.string().min(1, 'VTEX_ACCOUNT e obrigatoria'),
  VTEX_BASE_URL: z
    .string()
    .url('VTEX_BASE_URL precisa ser uma URL valida')
    // Normaliza a base para SO o host.
    //
    // Sem barra no final, para concatenar paths sem surpresa. E sem `/api` no
    // final: todo path deste codigo ja comeca com `/api/` (dataentities,
    // checkout), entao um `/api` aqui viraria `/api/api/...` e a VTEX
    // responderia 400 em TODA rota que toca o upstream.
    .transform((url) => url.replace(/\/+$/, '').replace(/\/api$/, '')),

  /**
   * Chave que protege as rotas NAO publicas.
   *
   * Opcional: quase todas as rotas sao publicas (o checkout e os componentes
   * React da loja chamam direto do navegador, onde uma chave nao seria
   * segredo). Sem API_KEY definida, as poucas rotas protegidas respondem
   * 503 SERVICE_NOT_CONFIGURED em vez de derrubar o boot.
   */
  API_KEY: z
    .string()
    .min(16, 'API_KEY precisa ter ao menos 16 caracteres')
    .optional(),

  /**
   * Integracoes externas herdadas do app VTEX IO. Opcionais: sem elas o
   * servico sobe normalmente e apenas as rotas que dependem delas respondem
   * 503 SERVICE_NOT_CONFIGURED, em vez de derrubar o boot inteiro.
   *
   * ATENCAO: no app original esses valores estavam HARDCODED no fonte
   * (clients/sintegra.ts e middlewares/getEmployee.ts). Foram movidos para ca
   * e devem ser rotacionados — os antigos estao no historico do outro repo.
   */
  SINTEGRA_TOKEN: z.string().min(1).optional(),
  SINTEGRA_BASE_URL: z
    .string()
    .url()
    .default('https://www.sintegraws.com.br/api/v1/execute-api.php'),

  SEARA_ENDPOINT: z.string().url().optional(),
  SEARA_USER: z.string().min(1).optional(),
  SEARA_KEY: z.string().min(1).optional(),
  SEARA_COOKIE: z.string().optional(),

  /**
   * Salesforce Marketing Cloud — pacote de API Server-to-Server dedicado ao
   * site Compre Seara (API Event: entrada de jornada + Data Extension).
   *
   * Opcionais como as demais integracoes: sem elas a rota do formulario
   * responde 503 SERVICE_NOT_CONFIGURED em vez de derrubar o boot.
   *
   * As duas base URIs sao especificas do tenant (o subdominio e o tenant id),
   * por isso nao tem default: vem junto das credenciais no pacote de API.
   */
  SFMC_CLIENT_ID: z.string().min(1).optional(),
  SFMC_CLIENT_SECRET: z.string().min(1).optional(),
  /** Business Unit (MID). Na Seara Alimentos: 110005209. */
  SFMC_ACCOUNT_ID: z.string().min(1).optional(),
  SFMC_AUTH_BASE_URI: z
    .string()
    .url()
    .transform((url) => url.replace(/\/+$/, ''))
    .optional(),
  SFMC_REST_BASE_URI: z
    .string()
    .url()
    .transform((url) => url.replace(/\/+$/, ''))
    .optional(),

  /**
   * CNPJ publico (publica.cnpj.ws). No fluxo antigo era chamada DIRETO do
   * navegador do cliente; agora e uma fonte como as outras, com timeout,
   * retry e cache do lado do servidor.
   */
  PUBLICA_CNPJ_BASE_URL: z.string().url().default('https://publica.cnpj.ws/cnpj'),

  /**
   * Injetadas pelo Render. Nao existem em desenvolvimento — servem so para a
   * pagina de status dizer qual commit esta no ar.
   */
  RENDER_SERVICE_NAME: z.string().optional(),
  RENDER_GIT_COMMIT: z.string().optional(),
  RENDER_GIT_BRANCH: z.string().optional(),

  // Opcionais com default
  CORS_ORIGINS: z.string().default('*'),
  VTEX_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  VTEX_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(3),

  /**
   * Timeout das consultas de documento. O plugin SN da SintegraWS ja foi
   * medido em 21s, entao o default e folgado de proposito — se o SN estourar,
   * o CNPJ perde a informacao de Simples Nacional.
   */
  SINTEGRA_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  /** A publica.cnpj.ws responde em ~300ms; nao vale esperar por ela. */
  PUBLICA_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),

  /**
   * Cache em memoria da consolidacao de CNPJ. Dado de Receita muda pouco;
   * 24h evita repetir os 21s do SN a cada clique em "Buscar".
   */
  CNPJ_CACHE_TTL_MS: z.coerce.number().int().min(0).default(24 * 60 * 60 * 1000),
  CNPJ_CACHE_MAX_ENTRIES: z.coerce.number().int().positive().default(1_000),

  /**
   * Cache das respostas NEGATIVAS (CNPJ que nenhuma fonte conhece). TTL curto
   * de proposito: protege a cota paga contra erro de digitacao repetido sem
   * segurar por muito tempo a resposta errada para uma empresa recem-aberta.
   */
  CNPJ_NEGATIVE_CACHE_TTL_MS: z.coerce.number().int().min(0).default(10 * 60 * 1000),

  /**
   * Validade do CNPJ guardado na entidade `CB` do Master Data.
   *
   * O CB nao expira sozinho. Situacao cadastral muda — e e ela que decide se a
   * venda PJ passa —, entao um documento mais velho que isto e reconsultado e
   * atualizado. `0` desliga a leitura do CB (a escrita continua).
   */
  CNPJ_MASTERDATA_TTL_DAYS: z.coerce.number().int().min(0).default(90),
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
  const parsed = envSchema.safeParse(process.env);

  if (!parsed.success) {
    const detalhes = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || '(raiz)'}: ${issue.message}`)
      .join('\n');
    // console.error de proposito: o logger depende de env, que acabou de falhar.
    console.error(`Variaveis de ambiente invalidas:\n${detalhes}`);
    process.exit(1);
  }

  return parsed.data;
}

export const env: Env = loadEnv();

/** Origens permitidas no CORS. `true` = qualquer origem. */
export function corsOrigins(): true | string[] {
  const raw = env.CORS_ORIGINS.trim();
  if (raw === '*' || raw === '') return true;
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}
