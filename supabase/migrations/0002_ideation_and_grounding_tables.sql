-- Phase 1, Task 1.2: Ideation & Grounding Bank Tables

CREATE TABLE public.atomic_concepts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sub_branch public.sub_branch NOT NULL,
  chapter text NOT NULL,
  concept_name text NOT NULL,
  concept_category text NOT NULL CHECK (
    concept_category IN (
      'law',
      'theorem',
      'identity',
      'apparatus',
      'system',
      'math_object',
      'scaffold',
      'reagent'
    )
  ),
  syllabus_year integer NOT NULL CHECK (syllabus_year > 0),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_atomic_concepts_active_branch_year
  ON public.atomic_concepts (sub_branch, syllabus_year, is_active);

CREATE TABLE public.pyq_blueprints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject text NOT NULL,
  sub_branch public.sub_branch NOT NULL,
  chapter text NOT NULL,
  abstract_pattern text NOT NULL,
  usage_count integer NOT NULL DEFAULT 0 CHECK (usage_count >= 0),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_pyq_blueprints_branch_chapter
  ON public.pyq_blueprints (sub_branch, chapter, usage_count);

-- Rule 1 compliance: strictly no raw problem statement or solution columns.
CREATE TABLE public.pyq_archive (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject text NOT NULL,
  year integer NOT NULL CHECK (year > 0),
  embedding public.vector(1536) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_pyq_archive_subject_year
  ON public.pyq_archive (subject, year);

CREATE TABLE public.inorganic_knowledge_base (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  chapter text NOT NULL,
  source text NOT NULL CHECK (source IN ('NCERT', 'JD_Lee')),
  fact_text text NOT NULL,
  embedding public.vector(1536) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_inorganic_knowledge_base_chapter
  ON public.inorganic_knowledge_base (chapter, source);
