# Moovibe — diagnóstico do pipeline e elegibilidade por metadados

Data da análise: 2 de dezembro de 2026. Horários do D1 estão em UTC.

## Resumo executivo

O Gemini não causou a paralisação observada. As duas credenciais fornecidas autenticaram e completaram geração JSON e embeddings. O último enriquecimento bem-sucedido ocorreu em `2026-11-25 05:15:54` e a última vetorização em `2026-11-25 05:16:05`. O último job terminou um segundo depois. O Worker atualmente implantado foi publicado em 26 de novembro e nenhum job começou depois desse deployment.

O estado remoto contém 376 jobs `ENRICH_MOVIE` em `queued`, todos marcados `awaiting_delivery`, sem jobs `running`. A Queue possui um produtor e um consumidor ligados ao Worker. Esse conjunto comprova uma interrupção no handoff publicação–consumo depois do último deployment. Os dados disponíveis não permitem distinguir entre mensagens não entregues e mensagens rejeitadas antes do claim. Um tail observado não produziu eventos durante a janela de inspeção.

Há também 4.273 jobs terminais em `error`. Eles ficam fora do backlog normal até recuperação administrativa. Entre eles estão 1.305 enriquecimentos, 2.892 indexações, 74 coletas e 2 descobertas. A maior parte é legado de quota ou credencial Gemini. Os erros recentes de enriquecimento são respostas JSON inválidas do Groq.

Foram corrigidos três defeitos no controle de capacidade Groq. A reserva interativa padrão podia consumir todo o piloto quando o limite era pequeno. O cliente também estimava bytes como tokens, podendo negar chamadas antes da rede. O planejador ainda aplicava a cota de um minuto ao volume publicado na fila, duplicando o controle feito pelo consumidor.

## Estado do catálogo

| Métrica | Quantidade |
| --- | ---: |
| Filmes descobertos | 18.908 |
| Coleta completa | 16.016 |
| Enriquecidos | 13.546 |
| Vetorizados | 13.546 |
| Descobertos aguardando coleta | 2.892 |
| Coletados aguardando enriquecimento | 2.470 |

Os 13.546 filmes enriquecidos também estão vetorizados. Portanto, a vetorização não possui backlog próprio neste snapshot. Ela parou porque nenhum enriquecimento posterior chegou à etapa seguinte.

### Idiomas mais frequentes

| Idioma | Total | Enriquecidos/vetorizados |
| --- | ---: | ---: |
| Inglês | 13.155 | 9.055 |
| Português | 1.797 | 1.548 |
| Espanhol | 1.689 | 1.521 |
| Francês | 469 | 279 |
| Japonês | 283 | 125 |
| Italiano | 236 | 167 |
| Alemão | 181 | 135 |
| Coreano | 142 | 69 |
| Chinês `zh` | 138 | 88 |
| Russo | 101 | 70 |

### Países com metadados preenchidos

16.727 filmes não possuem relação de país preenchida. Entre os demais, os maiores grupos são Austrália com 749 filmes, Brasil com 461, Estados Unidos com 445, Canadá com 434, Reino Unido com 157, Argentina com 114 e França com 104. Essa baixa cobertura geográfica justifica manter país como sinal de diversidade e observabilidade, sem usá-lo como requisito de elegibilidade.

## Provedores e circuitos

Os secrets `GEMINI_API_KEY`, `XAI_API_KEY`, `TMDB_API_KEY` e `ADMIN_TOKEN` existem no Worker. `XAI_API_KEY` contém a credencial Groq por compatibilidade legada.

O D1 registrou uma chamada Groq bem-sucedida em 2 de dezembro, com 970 tokens medidos e ampla capacidade restante. Isso comprova que a credencial Groq e o endpoint responderam. O circuito `generation-groq` foi aberto depois por um diagnóstico 503 até a virada UTC. Um circuito fechado ou aberto isoladamente não representa a disponibilidade real do provedor.

Os circuitos observados foram:

- `generation-groq` aberto por `PROVIDER_UNAVAILABLE 503` até `2026-12-03T00:00:00.477Z`.
- `generation-gemini` aberto por `INVALID_CREDENTIAL 400` até `2026-12-02T14:47:03.346Z`.
- `embedding-gemini` expirado, com motivo anterior `INVALID_CREDENTIAL 400`.
- `generation-xai` expirado e mantido apenas como histórico.

Não havia locks de enriquecimento ou embedding em `system_state`, nem jobs `running` órfãos. O cron atualizava `last_cron_at` e o último scheduler declarou `queue: available`. A descoberta histórica está pausada e a recente ativa.

## Testes das credenciais Gemini

Cada credencial recebeu um conjunto pequeno e independente de chamadas. Nenhum segredo foi persistido ou incluído na saída.

| Teste | Chave 1 | Chave 2 |
| --- | --- | --- |
| Listagem de modelos | Sucesso | Sucesso |
| JSON estruturado direto | Sucesso | Sucesso |
| JSON pelo `GeminiClient` | Sucesso | Sucesso |
| `gemini-embedding-2` / documento / 768 | Sucesso direto e cliente | Sucesso direto e cliente |
| `gemini-embedding-2` / consulta / 768 | Sucesso direto e cliente | Sucesso direto e cliente |
| `gemini-embedding-001` / documento / 768 | Sucesso direto e cliente | Sucesso direto e cliente |
| `gemini-embedding-001` / consulta / 768 | Sucesso direto e cliente | Sucesso direto e cliente |

`gemini-2.5-flash-lite` apareceu na listagem, mas retornou 404 informando que não está disponível para essas credenciais. `gemini-3.5-flash-lite` completou geração estruturada. O cliente passou a priorizar a família 3.5 e mantém fallbacks. `gemini-embedding-2` não apareceu na listagem, mas aceitou ambos os tipos de tarefa e retornou exatamente 768 dimensões. O modelo e a dimensão do índice existente foram preservados.

## Recuperação de candidatos

Antes da mudança, o canal textual só era consultado quando a união semântica e numérica tinha menos de três itens. O canal numérico aplicava `COALESCE(...,0)` às dimensões desconhecidas. A curadoria recebia simplesmente os 12 primeiros colocados. Uma exceção do Vectorize interrompia a recomendação.

Agora existe um índice FTS5 mantido por triggers sobre título, título original, sinopse, gêneros e palavras-chave. A busca usa `MATCH` e `bm25`, limita o resultado a 100 IDs e evita varredura integral por recomendação. Filmes coletados participam normalmente. Filmes apenas descobertos podem participar quando possuem sinopse suficiente.

O ranking possui sinais separados de similaridade numérica, semântica, textual, conceitos, qualidade e disponibilidade. Dimensões ausentes permanecem `null`. Pesos fixos evitam renormalização oportunista. O sinal textual forte pode superar um enriquecimento conhecido pouco relevante, enquanto metadados insuficientes não recebem pontuação textual.

A composição enviada à curadoria tem 12 itens e reserva até quatro vagas configuráveis para candidatos exclusivamente textuais. Esses filmes podem ocupar qualquer uma das três posições. A validação continua exigindo três IDs distintos e presentes no catálogo.

Falhas de embedding e Vectorize são registradas separadamente. Os canais numérico e textual continuam operando. Os eventos agora armazenam contagem textual, exclusivos textuais, falhas de recuperação e o nível de processamento do principal e das alternativas.

## Custos e latência

O FTS acrescenta uma consulta indexada com limite 100 e uma carga inicial de 18.908 documentos durante a migração. Atualizações futuras são incrementais por trigger. A carga enviada à IA continua limitada a 12 filmes e não cria chamadas adicionais de curadoria. O canal textual aumenta a leitura de D1 em uma consulta indexada por recomendação e reduz dependência de Gemini e Vectorize durante falhas.

Enriquecimento sob demanda é viável como evolução, mas não foi acoplado à requisição: Pages não possui hoje um produtor da Queue e bloquear a resposta à espera do pipeline aumentaria custo e latência. O desenho recomendado é emitir, de forma autenticada e não bloqueante, no máximo um sinal deduplicado para finalistas ainda não enriquecidos; a recomendação atual deve terminar com os metadados já disponíveis.

## Testes automatizados

A suíte cobre:

- filme sem enriquecimento e vetor como principal e alternativa;
- canal textual ativo com mais de três resultados vetoriais;
- dimensões ausentes como desconhecidas;
- metadados fortes superando enriquecimento pouco relevante;
- metadados insuficientes sem vantagem artificial;
- continuidade quando embedding ou Vectorize falha;
- composição configurável dos 12 finalistas;
- IDs distintos e validados;
- controle de capacidade e recuperação do pipeline.

Resultado final: `406` testes aprovados e typecheck aprovado.

## Implantação

1. Publicar esta branch em ambiente de preview.
2. Aplicar `0012_metadata_retrieval.sql` no D1. A migração cria e preenche o FTS e adiciona colunas de observabilidade.
3. Implantar o Worker para levar as correções de capacidade e o novo `GeminiClient`.
4. Implantar Pages com `RECOMMENDER_VERSION=catalog-v6-metadata-inclusive` e `METADATA_CURATOR_SLOTS=4`.
5. Verificar os eventos `catalog_candidates`, `candidate_retrieval_degraded` e `catalog_selection_processing`.
6. Executar uma recuperação administrativa pequena dos jobs terminais elegíveis e acompanhar Queue, Groq e Gemini antes de aumentar o lote.

Nenhuma migração remota, rotação de secret, reprocessamento ou deployment foi executado nesta análise.

## Rollback

Reimplantar a versão anterior do Worker e de Pages restaura o comportamento de aplicação. A tabela FTS e as colunas adicionais podem permanecer sem afetar o código anterior. A remoção física do índice deve ser feita em uma migração separada somente depois de confirmar que nenhum deployment usa o canal textual.
