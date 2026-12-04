import { z } from 'zod';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { logger } from '../../config/logger.js';
import { MASTERDATA_ACCEPT, vtexRequest } from '../../services/vtex/client.js';
import { UpstreamError } from '../../services/vtex/errors.js';
import { createDocument, createdDocumentId } from '../../services/vtex/masterdata.js';

const documentListSchema = z.array(z.record(z.unknown()));

/**
 * Estas rotas recebem entidade, condicao e campos de quem chama (corpo da
 * requisicao, ou URL no caso do acronimo da `postDataMD`) e repassam para o
 * Master Data. E um proxy generico: quem chama escolhe o que ler e escrever.
 *
 * ATENCAO: no VTEX IO isso ficava atras da policy do proprio VTEX IO. Aqui a
 * unica barreira e o `x-api-key`. Quem tem a chave le e escreve QUALQUER
 * entidade do Master Data da conta — e com a `postDataMD` tambem CRIA
 * documento nela. Vale restringir a uma allowlist de entidades quando formos
 * melhorar; e o unico controle que faltaria aqui.
 */

const getDataBody = z.object({
  entity: z.string().min(1),
  condition: z.string().min(1),
  fieldsToReturn: z.string().min(1),
});

/**
 * getDataInMasterData — porte de `middlewares/getDataInMasterData.ts`.
 * Devolve o PRIMEIRO documento encontrado, ou `success: false`.
 * O original engolia qualquer erro e devolvia `null`; aqui erro de rede ou
 * credencial sobe, mas "nao encontrou" continua sendo 200 com success falso.
 */
export const getDataInMasterData = asyncHandler(async (req, res) => {
  const { entity, condition, fieldsToReturn } = getDataBody.parse(req.body);

  const documents = await vtexRequest({
    path: `/api/dataentities/${entity}/search?${condition}&_fields=${fieldsToReturn}`,
    schema: documentListSchema,
    headers: { Accept: MASTERDATA_ACCEPT },
  });

  const first = documents[0] ?? null;

  if (first === null) {
    res.status(200).json({
      success: false,
      message: 'Nenhum dado localizado no masterdata.',
      data: null,
    });
    return;
  }

  res.status(200).json({
    success: true,
    message: 'Dados retornados com sucesso.',
    data: first,
  });
});

const updateBody = z.object({
  acronym: z.string().min(1),
  getCondition: z.string().min(1),
  payload: z.record(z.unknown()),
});

/**
 * updateDataMD — porte de `middlewares/updateDataMD.ts`.
 *
 * Busca o documento pela condicao, aplica PATCH e relê para devolver o estado
 * final (sem o `id`, como no original).
 */
export const updateDataMD = asyncHandler(async (req, res) => {
  const { acronym, getCondition, payload } = updateBody.parse(req.body);

  const find = async (): Promise<Record<string, unknown> | null> => {
    const documents = await vtexRequest({
      path: `/api/dataentities/${acronym}/search?${getCondition}`,
      schema: documentListSchema,
      headers: { Accept: MASTERDATA_ACCEPT },
    });
    return documents[0] ?? null;
  };

  const current = await find();

  if (current === null) {
    // Mensagem preservada do original (o front faz match nela).
    res.status(200).json('ID não encontrado no MD');
    return;
  }

  const id = current['id'];
  if (typeof id !== 'string' || id === '') {
    throw new UpstreamError(
      'VTEX',
      502,
      'MASTERDATA_DOCUMENT_WITHOUT_ID',
      `Documento de ${acronym} veio sem id`,
    );
  }

  await vtexRequest({
    path: `/api/dataentities/${acronym}/documents/${id}`,
    method: 'PATCH',
    body: payload,
    schema: z.null(),
    headers: { Accept: MASTERDATA_ACCEPT },
  });

  const updated = await find();
  if (updated === null) {
    logger.warn({ acronym, id }, 'Documento sumiu logo apos o PATCH');
    res.status(200).json({});
    return;
  }

  const { id: _id, ...withoutId } = updated;

  res.set('Cache-Control', 'public, max-age=120'); // 2 minutos, como no original
  res.status(200).json(withoutId);
});

/**
 * Acronimo da entidade. Vai montado no path da chamada ao Master Data, por
 * isso a allowlist de caracteres: sem ela um `..%2f` no parametro escolheria
 * outro endpoint da API da VTEX.
 */
const acronymParams = z.object({
  acronym: z
    .string()
    .min(1)
    .regex(/^[A-Za-z0-9_-]+$/, 'acronym aceita so letras, numeros, _ e -'),
});

/**
 * Campos do documento novo, crus — sem envelope `{ payload: ... }`.
 *
 * Na `updateDataMD` o corpo carrega tambem entidade e condicao, entao o
 * payload precisa de um campo proprio. Aqui a entidade esta na URL e nao ha
 * mais nada para dividir espaco com os campos, entao o corpo E o payload.
 *
 * Corpo vazio e barrado: criar documento sem nenhum campo e erro de quem
 * chama, nao intencao — e o Master Data aceitaria, deixando lixo na entidade.
 */
const createPayload = z
  .record(z.unknown())
  .refine((payload) => Object.keys(payload).length > 0, 'Corpo vazio: nada a gravar');

/**
 * postDataMD (`POST /middleware/checkout/md/create/:acronym`) — o par de
 * criacao da `updateDataMD`. **Rota nova**, nao e porte: o app VTEX IO so
 * tinha leitura e PATCH, entao criar documento exigia ou chamar a VTEX direto
 * do navegador (com a chave no bundle) ou um PATCH que falha em silencio
 * quando o documento ainda nao existe.
 *
 * Nao faz upsert de proposito: o POST do Master Data nao conhece a condicao de
 * busca, e procurar antes transformaria a rota em dois contratos num. Quem
 * precisa de upsert por chave usa a `customers/birth-date` (CL) como modelo.
 *
 * Resposta 201:
 *   { "success": true, "id": "abc-123", "href": "https://.../documents/abc-123" }
 *
 * O `id` sai do `createdDocumentId`, que resolve qual dos dois identificadores
 * da resposta da VTEX e utilizavel — ver o porque no proprio helper.
 */
export const postDataMD = asyncHandler(async (req, res) => {
  const { acronym } = acronymParams.parse(req.params);
  const payload = createPayload.parse(req.body);

  const created = await createDocument(acronym, payload);
  const id = createdDocumentId(created, acronym);

  // So os NOMES dos campos no log: o valor pode ser dado pessoal, e esta rota
  // aceita qualquer entidade.
  logger.info(
    { acronym, id, fields: Object.keys(payload) },
    'Documento CRIADO no Master Data',
  );

  if (id === null) {
    // 201 ainda: o documento existe. Mas sem id quem chamou nao consegue
    // atualiza-lo depois, e isso precisa aparecer.
    logger.warn({ acronym }, 'Master Data criou documento sem devolver id');
  }

  res.status(201).json({
    success: true,
    id,
    ...(created.Href !== undefined ? { href: created.Href } : {}),
  });
});
