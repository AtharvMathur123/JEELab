-- Phase 1, Task 1.5: pgvector HNSW Cosine Indexes & Similarity RPCs

CREATE INDEX idx_questions_embedding_hnsw
  ON public.questions
  USING hnsw (embedding public.vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX idx_pyq_archive_embedding_hnsw
  ON public.pyq_archive
  USING hnsw (embedding public.vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE INDEX idx_inorganic_knowledge_base_embedding_hnsw
  ON public.inorganic_knowledge_base
  USING hnsw (embedding public.vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

CREATE OR REPLACE FUNCTION public.match_similar_questions(
  query_embedding public.vector(1536),
  match_limit integer DEFAULT 10
)
RETURNS TABLE (
  question_id uuid,
  cosine_similarity double precision
)
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
BEGIN
  IF query_embedding IS NULL OR public.vector_dims(query_embedding) <> 1536 THEN
    RAISE EXCEPTION 'query_embedding must be a non-null 1536-dimensional vector (got %)',
      COALESCE(public.vector_dims(query_embedding)::text, 'NULL')
      USING ERRCODE = '22000';
  END IF;

  RETURN QUERY
  SELECT
    q.id AS question_id,
    (1 - (q.embedding OPERATOR(public.<=>) query_embedding))::double precision AS cosine_similarity
  FROM public.questions q
  WHERE q.embedding IS NOT NULL
    AND q.status IN ('published', 'auto_validated')
  ORDER BY q.embedding OPERATOR(public.<=>) query_embedding ASC
  LIMIT GREATEST(COALESCE(match_limit, 10), 0);
END;
$$;

CREATE OR REPLACE FUNCTION public.max_pyq_similarity(
  query_embedding public.vector(1536)
)
RETURNS double precision
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
DECLARE
  highest_similarity double precision;
BEGIN
  IF query_embedding IS NULL OR public.vector_dims(query_embedding) <> 1536 THEN
    RAISE EXCEPTION 'query_embedding must be a non-null 1536-dimensional vector (got %)',
      COALESCE(public.vector_dims(query_embedding)::text, 'NULL')
      USING ERRCODE = '22000';
  END IF;

  SELECT (1 - (pa.embedding OPERATOR(public.<=>) query_embedding))::double precision
  INTO highest_similarity
  FROM public.pyq_archive pa
  ORDER BY pa.embedding OPERATOR(public.<=>) query_embedding ASC
  LIMIT 1;

  RETURN COALESCE(highest_similarity, 0.0::double precision);
END;
$$;

CREATE OR REPLACE FUNCTION public.match_inorganic_facts(
  target_chapter text,
  query_embedding public.vector(1536),
  match_limit integer DEFAULT 5
)
RETURNS TABLE (
  id uuid,
  chapter text,
  source text,
  fact_text text,
  cosine_similarity double precision
)
LANGUAGE plpgsql
STABLE
SET search_path = public
AS $$
BEGIN
  IF query_embedding IS NULL OR public.vector_dims(query_embedding) <> 1536 THEN
    RAISE EXCEPTION 'query_embedding must be a non-null 1536-dimensional vector (got %)',
      COALESCE(public.vector_dims(query_embedding)::text, 'NULL')
      USING ERRCODE = '22000';
  END IF;

  RETURN QUERY
  SELECT
    ikb.id,
    ikb.chapter,
    ikb.source,
    ikb.fact_text,
    (1 - (ikb.embedding OPERATOR(public.<=>) query_embedding))::double precision AS cosine_similarity
  FROM public.inorganic_knowledge_base ikb
  WHERE target_chapter IS NULL OR ikb.chapter = target_chapter
  ORDER BY ikb.embedding OPERATOR(public.<=>) query_embedding ASC
  LIMIT GREATEST(COALESCE(match_limit, 5), 0);
END;
$$;
