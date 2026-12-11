import { z } from 'zod';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { logger } from '../../config/logger.js';
import { STORE_TIME_ZONE, parseFlexibleDate } from '../../mappers/date.js';
import { sendSfmcEvent } from '../../services/sfmc/client.js';
import { AppError, UpstreamError } from '../../services/vtex/errors.js';
import { createDocument, createdDocumentId } from '../../services/vtex/masterdata.js';

/**
 * Landing page "Vendas Kit" (formulario de interesse em Kits Festa).
 *
 * Uma request, dois destinos com payloads diferentes:
 * - Marketing Cloud: so os campos do documento "API Event – Formulario de
 *   Interesse Kit Festa Compre Seara" (`buildSfmcData`). Campo que nao existe
 *   na Data Extension faz o evento falhar, por isso CPF, nascimento e os
 *   opt-ins de email/WhatsApp NAO vao para la.
 * - Master Data (VK): tudo o que o formulario coleta.
 *
 * Jornada/Data Extension: API_EVENT_Kit_Festa_Compre_Seara.
 */
const EVENT_DEFINITION_KEY: string = 'APIEvent-56944b04-9493-f097-a170-645c0b426424';

/** Ate 99 kits vai a faixa 1_99 com a quantidade exata; 100+ vai 100_MAIS sem ela. */
const EXACT_QUANTITY_MAX = 99;

/** Entidade do Master Data v1 onde o lead fica guardado (backup/reprocesso). */
const MASTERDATA_ACRONYM = 'VK';

/** Limites dos campos de log na entidade VK (sfmcError Varchar 100, sfmcLog Text). */
const SFMC_ERROR_MAX_CHARS = 100;
const SFMC_LOG_MAX_CHARS = 700;

/**
 * Resume a falha do Marketing Cloud para gravar no Master Data:
 * `code` curto e filtravel, `log` com status, mensagem e trecho da resposta.
 * Nunca inclui o payload enviado (dado pessoal ja esta nos outros campos).
 */
function describeSfmcError(error: unknown): { code: string; log: string } {
  if (error instanceof UpstreamError) {
    const parts = [
      error.upstreamStatus !== undefined ? String(error.upstreamStatus) : null,
      error.message,
      error.upstreamBody ? `resposta: ${error.upstreamBody}` : null,
    ].filter(Boolean);
    return { code: error.code, log: parts.join(' | ') };
  }
  if (error instanceof AppError) {
    return { code: error.code, log: `${error.status} | ${error.message}` };
  }
  return {
    code: 'SFMC_UNKNOWN_ERROR',
    log: error instanceof Error ? error.message : String(error),
  };
}

const NAME_REGEX = /^[A-Za-zÀ-ÿ\s]+$/;

const UFS = [
  'AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA',
  'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO',
] as const;

/** Digitos verificadores do CPF (so digitos). */
function isValidCpf(cpf: string): boolean {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  const digit = (length: number): number => {
    let sum = 0;
    for (let i = 0; i < length; i += 1) sum += Number(cpf[i]) * (length + 1 - i);
    const rest = (sum * 10) % 11;
    return rest === 10 ? 0 : rest;
  };
  return digit(9) === Number(cpf[9]) && digit(10) === Number(cpf[10]);
}
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Idade em anos completos numa data ISO `YYYY-MM-DD`. */
function ageFrom(isoDate: string, now = new Date()): number {
  const [year, month, day] = isoDate.split('-').map(Number) as [number, number, number];
  let age = now.getFullYear() - year;
  const currentMonth = now.getMonth() + 1;
  if (currentMonth < month || (currentMonth === month && now.getDate() < day)) age -= 1;
  return age;
}

/** Data/hora atual em Brasilia: `YYYY-MM-DDTHH:MM:SS` (sem fuso, como o SFMC pede). */
function nowInBrasilia(date = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: STORE_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .format(date)
    .replace(' ', 'T');
}

const leadBody = z.object({
  name: z
    .string()
    .transform((value) => value.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(2).max(200).regex(NAME_REGEX, 'name aceita so letras e espacos')),
  email: z
    .string()
    .transform((value) => value.trim().toLowerCase())
    .pipe(z.string().max(254).regex(EMAIL_REGEX, 'email invalido')),
  /** Aceita mascarado `(11) 99999-9999`, so digitos, ou ja com 55. */
  phone: z
    .string()
    .transform((value) => {
      const digits = value.replace(/\D/g, '');
      return digits.length === 13 && digits.startsWith('55') ? digits : `55${digits}`;
    })
    .pipe(z.string().regex(/^55\d{11}$/, 'phone precisa ter DDD + 9 digitos')),
  /** Aceita `dd/mm/aaaa` ou `aaaa-mm-dd`; sai sempre ISO. */
  birthDate: z
    .string()
    .transform((value) => parseFlexibleDate(value.trim()))
    .refine((iso): iso is string => iso !== null, 'birthDate invalida')
    .refine((iso) => iso !== null && ageFrom(iso) >= 18, 'idade minima de 18 anos')
    .refine((iso) => iso !== null && ageFrom(iso) <= 120, 'birthDate invalida'),
  acceptPolicy: z.literal(true, { errorMap: () => ({ message: 'acceptPolicy obrigatorio' }) }),
  acceptCommunications: z.literal(true, {
    errorMap: () => ({ message: 'acceptCommunications obrigatorio' }),
  }),
  /** Checkbox desmarcado vai como false, nunca omitido. */
  optin: z.boolean().default(false),
  /** Aceita com ou sem mascara; sai so digitos. */
  cpf: z
    .string()
    .transform((value) => value.replace(/\D/g, ''))
    .refine(isValidCpf, 'cpf invalido'),
  /** Nome do produto escolhido no select (catalogo). */
  kitInterest: z.string().trim().min(1).max(100),
  state: z
    .string()
    .transform((value) => value.trim().toUpperCase())
    .pipe(z.enum(UFS)),
  /** Obrigatoria: o Marketing Cloud exige Cidade. */
  city: z
    .string()
    .transform((value) => value.trim().replace(/\s+/g, ' '))
    .pipe(z.string().min(2, 'city obrigatoria').max(100)),
  kitQuantity: z.coerce.number().int().min(1).max(100_000),
  isCompany: z.boolean(),
  /** true = ja comprou em anos anteriores; false = primeira vez. */
  purchasedBefore: z.boolean(),
});

/**
 * `POST /middleware/checkout/vendas-kit/lead`
 *
 * Registra o lead nos dois destinos:
 *  1. Marketing Cloud — API Event da jornada (sem retry, para nao duplicar).
 *  2. Master Data `EB` — backup, com `sfmcSent` para reprocessar o que falhou.
 *
 * Basta UM destino aceitar para a resposta ser 201: o usuario ja recebe o
 * e-book e o lead nao se perde. Os dois falhando, 502.
 *
 * Request:
 *   { "name": "Maria Silva", "email": "maria@email.com",
 *     "phone": "(11) 99999-9999", "birthDate": "20/08/1994",
 *     "cpf": "123.456.789-09", "kitInterest": "Ave Fiesta",
 *     "state": "SP", "city": "Campinas", "kitQuantity": 10,
 *     "isCompany": true, "purchasedBefore": false,
 *     "acceptPolicy": true, "acceptCommunications": true, "optin": true }
 *
 * Resposta 201:
 *   { "success": true, "sfmcSent": true, "id": "ba3d7f27-..." }
 */
type VendasKitLead = z.infer<typeof leadBody>;

/**
 * `Data` do evento, no formato do documento da Seara (secao 4).
 * - Finalidade: EMPRESA | CONSUMO_PROPRIO (de isCompany).
 * - FaixaQuantidade: 1_99 | 100_MAIS; QuantidadeExata so na faixa 1_99.
 * - Kits: nome do produto do catalogo escolhido no select.
 * - AnosCompra e CodIBGE nao sao coletados pelo formulario: nao vao.
 */
function buildSfmcData(
  lead: VendasKitLead,
  createdDate: string,
): Record<string, string | number | boolean> {
  const exact = lead.kitQuantity <= EXACT_QUANTITY_MAX;

  return {
    EmailAddress: lead.email,
    PersonName: lead.name.slice(0, 150),
    FormattedE164PhoneNumber: lead.phone,
    Cidade: lead.city,
    UF: lead.state,
    ComprouAnosAnteriores: lead.purchasedBefore,
    Finalidade: lead.isCompany ? 'EMPRESA' : 'CONSUMO_PROPRIO',
    FaixaQuantidade: exact ? '1_99' : '100_MAIS',
    ...(exact ? { QuantidadeExata: lead.kitQuantity } : {}),
    Kits: lead.kitInterest,
    CreatedDate: createdDate,
    Aceite_Politica: lead.acceptPolicy,
    Aceite_Comunicacoes: lead.acceptCommunications,
    Optin_Uso_Imagem: lead.optin,
  };
}

export const registerVendasKitLead = asyncHandler(async (req, res) => {
  const lead = leadBody.parse(req.body);
  const birthDate = lead.birthDate as string; // garantido pelo refine
  const createdDate = nowInBrasilia();

  // 1. Marketing Cloud
  let sfmcSent = false;
  let sfmcError: string | null = null;
  let sfmcLog: string | null = null;

  try {
    await sendSfmcEvent({
      ContactKey: lead.email,
      EventDefinitionKey: EVENT_DEFINITION_KEY,
      Data: buildSfmcData(lead, createdDate),
    });
    sfmcSent = true;
  } catch (error) {
    const described = describeSfmcError(error);
    sfmcError = described.code.slice(0, SFMC_ERROR_MAX_CHARS);
    sfmcLog = described.log.slice(0, SFMC_LOG_MAX_CHARS);
    logger.error({ err: error }, 'Vendas Kit: falha ao enviar evento ao Marketing Cloud');
  }

  // 2. Master Data
  let saved = false;
  let id: string | null = null;

  try {
    const created = await createDocument(MASTERDATA_ACRONYM, {
      name: lead.name,
      email: lead.email,
      phone: lead.phone,
      birthDate,
      createdDate,
      acceptPolicy: lead.acceptPolicy,
      acceptCommunications: lead.acceptCommunications,
      optinImage: lead.optin,
      optinEmail: lead.optin,
      optinPhone: lead.optin,
      cpf: lead.cpf,
      kitInterest: lead.kitInterest,
      state: lead.state,
      city: lead.city,
      kitQuantity: lead.kitQuantity,
      isCompany: lead.isCompany,
      purchasedBefore: lead.purchasedBefore,
      sfmcSent,
      // Vazios quando o envio deu certo; preenchidos = lead a reprocessar.
      ...(sfmcError !== null ? { sfmcError, sfmcLog } : {}),
    });
    id = createdDocumentId(created, MASTERDATA_ACRONYM);
    saved = true;
  } catch (error) {
    logger.error({ err: error }, 'Vendas Kit: falha ao gravar no Master Data');
  }

  // So status, nunca o dado pessoal.
  logger.info({ sfmcSent, sfmcError, saved, id }, 'Vendas Kit: lead processado');

  if (!sfmcSent && !saved) {
    throw new AppError(
      502,
      'VENDAS_KIT_LEAD_NOT_REGISTERED',
      'Nao foi possivel registrar o lead no Marketing Cloud nem no Master Data',
    );
  }

  res.status(201).json({ success: true, sfmcSent, id });
});
