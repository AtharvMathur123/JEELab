-- Phase 1, Task 1.1: Core Postgres Extensions & Domain Enums

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

CREATE TYPE public.question_status AS ENUM (
  'draft',
  'repairing',
  'auto_validated',
  'published',
  'quarantined',
  'fixed',
  'retired'
);

CREATE TYPE public.question_type AS ENUM (
  'single_choice',
  'multi_correct',
  'numerical',
  'match_list',
  'paragraph'
);

CREATE TYPE public.sub_branch AS ENUM (
  'physics',
  'math',
  'physical_chem',
  'organic_chem',
  'inorganic_chem'
);

CREATE TYPE public.verification_route AS ENUM (
  'sympy',
  'rdkit',
  'rag'
);

CREATE TYPE public.solver_agreement_type AS ENUM (
  'unanimous',
  'symbolic_tiebreak'
);

CREATE TYPE public.flag_reason AS ENUM (
  'wrong_answer',
  'diagram_error',
  'typo',
  'ambiguous'
);

CREATE TYPE public.flag_status AS ENUM (
  'open',
  'investigating',
  'confirmed',
  'dismissed',
  'resolved'
);

CREATE TYPE public.answer_mode AS ENUM (
  'practice',
  'test_session'
);

CREATE TYPE public.batch_status AS ENUM (
  'running',
  'completed',
  'tripped',
  'failed'
);
