import { z } from 'zod';
import { asyncHandler } from '../../middleware/asyncHandler.js';
import { TtlCache } from '../../services/cache/ttlCache.js';
import { searchDocuments, type MasterDataDocument } from '../../services/vtex/masterdata.js';

/**
 * Posts do blog/notícias da loja (compre.seara.com.br: home "Últimas
 * postagens", /noticias e /noticias/post/:slug).
 *
 * A loja lia as entidades CY/CV direto do Master Data com o cookie do
 * visitante; a VTEX passou a responder 403 para essa leitura anônima. Aqui a
 * leitura sai com a AppKey do middleware — por isso entidade, campos e filtros
 * são FIXOS nesta rota (nada de entidade vinda de quem chama, ao contrário da
 * `getDataInMasterData`).
 */
const POSTS_ACRONYM = 'CY';
const POST_SCHEMA_ACRONYM = 'CV';

/** Campos da listagem. Sem `content`, que é o HTML inteiro do post. */
const LIST_FIELDS = [
  'post_id',
  'slug',
  'title',
  'excerpt',
  'author',
  'category_name',
  'category_slug',
  'comment_status',
  'created_at',
  'featured_image',
  'link',
] as const;

const DETAIL_FIELDS = [...LIST_FIELDS, 'content'] as const;

/** Master Data v1 devolve no máximo 100 documentos por requisição de search. */
const MD_PAGE_SIZE = 100;
const MAX_LIMIT = 500;
const SORT = 'created_at DESC';

/** Post muda pouco; 5 min segura o tráfego da home sem atrasar publicação. */
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_CONTROL = 'public, max-age=300, stale-while-revalidate=600';

const listCache = new TtlCache<MasterDataDocument[]>({ ttlMs: CACHE_TTL_MS, maxEntries: 100 });
const detailCache = new TtlCache<PostDetail>({ ttlMs: CACHE_TTL_MS, maxEntries: 500 });

/** Slug de post/categoria: vai dentro do `_where`, então só caracteres seguros. */
const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9-]{1,200}$/, 'slug aceita so letras minusculas, numeros e -');

const listQuery = z.object({
  category: slugSchema.optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).default(MAX_LIMIT),
});

const detailParams = z.object({ slug: slugSchema });

async function fetchPosts(category: string | undefined, limit: number): Promise<MasterDataDocument[]> {
  // Sem categoria: condição que vale para todo post (o `_where` vazio não é
  // um filtro documentado do Master Data).
  const where = category !== undefined ? `category_slug=${category}` : 'post_id is not null';
  const posts: MasterDataDocument[] = [];
  const seen = new Set<unknown>();

  for (let page = 1; posts.length < limit; page += 1) {
    const batch = await searchDocuments(
      POSTS_ACRONYM,
      LIST_FIELDS,
      where,
      { page, pageSize: MD_PAGE_SIZE },
      { sort: SORT },
    );

    for (const post of batch) {
      // O REST-Range pode sobrepor um item entre páginas; o post_id deduplica.
      const key = post['post_id'] ?? post['slug'];
      if (seen.has(key)) continue;
      seen.add(key);
      posts.push(post);
    }

    if (batch.length < MD_PAGE_SIZE) break;
  }

  return posts.slice(0, limit);
}

/**
 * `GET /middleware/checkout/posts?category=<slug>&limit=<n>`
 *
 * Resposta 200: `{ "posts": [ { post_id, slug, title, ... } ] }`, do mais
 * recente para o mais antigo. Sem `category`, devolve todas as categorias.
 */
export const listPosts = asyncHandler(async (req, res) => {
  const { category, limit } = listQuery.parse(req.query);
  const key = `${category ?? '*'}|${limit}`;

  let posts = listCache.get(key)?.value;
  if (posts === undefined) {
    posts = await fetchPosts(category, limit);
    listCache.set(key, posts);
  }

  res.set('Cache-Control', CACHE_CONTROL);
  res.status(200).json({ posts });
});

interface PostDetail {
  post: MasterDataDocument | null;
  /** JSON-LD estático do post (entidade CV), quando existir. */
  jsonLd: unknown;
}

/**
 * `GET /middleware/checkout/posts/:slug`
 *
 * Resposta 200: `{ "post": {...} | null, "jsonLd": <json_ld_static> | null }`.
 * Post inexistente é 200 com `post: null` (a página decide o que mostrar).
 */
export const getPost = asyncHandler(async (req, res) => {
  const { slug } = detailParams.parse(req.params);

  let detail = detailCache.get(slug)?.value;
  if (detail === undefined) {
    const [post] = await searchDocuments(POSTS_ACRONYM, DETAIL_FIELDS, `slug=${slug}`, {
      page: 1,
      pageSize: 1,
    });

    let jsonLd: unknown = null;
    const postId = post?.['post_id'];
    if (typeof postId === 'string' && /^[A-Za-z0-9-]+$/.test(postId)) {
      const [schema] = await searchDocuments(
        POST_SCHEMA_ACRONYM,
        ['json_ld_static'],
        `post_id=${postId}`,
        { page: 1, pageSize: 1 },
      );
      jsonLd = schema?.['json_ld_static'] ?? null;
    }

    detail = { post: post ?? null, jsonLd };
    if (detail.post !== null) detailCache.set(slug, detail);
  }

  res.set('Cache-Control', CACHE_CONTROL);
  res.status(200).json(detail);
});
