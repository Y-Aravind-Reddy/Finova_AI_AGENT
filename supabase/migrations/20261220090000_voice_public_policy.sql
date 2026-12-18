-- ==============================================================================
-- FINOVA AI — VOICE AGENT: PUBLIC POLICY SEARCH (build step 7)
-- Migration ID: 20261220090000_voice_public_policy
-- Spec: docs/AGENT_BUILD_SPEC.md section 4.4 (policy answers only)
--
-- Phone callers are not signed in, so the voice agent has NO account access and
-- does not use the service role. It may only search policy documents that an
-- ADMIN has explicitly marked as safe for the public:
--
--     UPDATE public.ai_knowledge_documents
--     SET metadata = COALESCE(metadata, '{}'::jsonb) || '{"voice_public": true}'::jsonb
--     WHERE id = '<document uuid>';
--
-- voice_search_public_policy() returns chunks of those documents only, for one
-- tenant (the bank that owns the dialled number). Nothing else is readable.
-- It only reads, so no audit row is written.
--
-- Safe to re-run (CREATE OR REPLACE / IF NOT EXISTS).
-- ==============================================================================

-- Fast lookup of the (few) public documents per tenant.
CREATE INDEX IF NOT EXISTS idx_ai_knowledge_documents_voice_public
    ON public.ai_knowledge_documents (tenant_id)
    WHERE (metadata->>'voice_public') = 'true';

CREATE OR REPLACE FUNCTION public.voice_search_public_policy(
    p_tenant_id       TEXT,
    p_query_embedding extensions.vector(768),
    p_match_count     INT DEFAULT 4
)
RETURNS TABLE (document_id UUID, title TEXT, content TEXT, similarity DOUBLE PRECISION)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
    SELECT c.document_id,
           d.title,
           LEFT(c.content, 1500),
           (1 - (c.embedding <=> p_query_embedding))::DOUBLE PRECISION AS similarity
    FROM public.ai_document_chunks c
    JOIN public.ai_knowledge_documents d ON d.id = c.document_id
    WHERE d.tenant_id = p_tenant_id
      AND c.tenant_id = p_tenant_id
      AND (d.metadata->>'voice_public') = 'true'
      AND c.embedding IS NOT NULL
      AND (1 - (c.embedding <=> p_query_embedding)) >= 0.5
    ORDER BY c.embedding <=> p_query_embedding
    LIMIT LEAST(GREATEST(COALESCE(p_match_count, 4), 1), 6);
$$;

-- Public documents only, so the anon key (used by the voice webhook) may call it.
REVOKE ALL ON FUNCTION public.voice_search_public_policy(TEXT, extensions.vector, INT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.voice_search_public_policy(TEXT, extensions.vector, INT) TO anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

-- ==============================================================================
-- VERIFY (optional)
-- SELECT id, title FROM public.ai_knowledge_documents WHERE metadata->>'voice_public' = 'true';
-- ==============================================================================
