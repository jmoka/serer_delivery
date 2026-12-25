import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { PlanosService } from '../planos/planos.service';

export interface ImpressoraBody {
  nome: string;
  setor: string;
  tipo_conexao: 'local' | 'rede';
  endereco?: string;
  ativo?: boolean;
  nome_sistema?: string;
  ponto_preparo?: boolean;
  icone?: string;
  espaco_corte_linhas?: number;
  espaco_inicio_linhas?: number;
  // Variante exclusiva de outro ponto de preparo (ver migration
  // ponto_preparo_exclusividade) -- preenchidos juntos: sem base_id, exclusivos
  // não tem efeito nenhum (ninguém nunca é redirecionado pra cá).
  ponto_preparo_base_id?: number | null;
  garcons_exclusivos_ids?: number[];
}

@Injectable()
export class ImpressorasService {
  constructor(
    private supabase: SupabaseService,
    private planos: PlanosService,
  ) {}

  async listar(restaurantId: number) {
    const { data, error } = await this.supabase.client
      .from('impressoras')
      .select('id, nome, setor, tipo_conexao, endereco, ativo, nome_sistema, token, ponto_preparo, icone, espaco_corte_linhas, espaco_inicio_linhas, ponto_preparo_base_id, garcons_exclusivos_ids, created_at')
      .eq('restaurant_id', restaurantId)
      .order('created_at', { ascending: true });
    if (error) throw error;
    return data;
  }

  // Base válida: qualquer impressora do mesmo restaurante, que não seja ela mesma
  // nem já seja uma variante de outra (evita encadear Bar -> Bar 2 -> Bar 3). Não
  // exige ponto_preparo=true -- Cozinha/Bar "de fábrica" têm tela fixa própria e
  // nunca passaram pelo cadastro novo, mas continuam sendo impressoras normais e
  // podem servir de base pra uma variante exclusiva igual qualquer outra.
  private async validarPontoPreparoBase(restaurantId: number, baseId: number, idAtual?: number) {
    if (idAtual && baseId === idAtual) throw new BadRequestException('Um ponto de preparo não pode ser variante de si mesmo');
    const { data } = await this.supabase.client
      .from('impressoras')
      .select('id, ponto_preparo_base_id')
      .eq('id', baseId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!data) throw new BadRequestException('Ponto de preparo base inválido');
    if (data.ponto_preparo_base_id) throw new BadRequestException('Esse ponto já é uma variante exclusiva -- escolha o ponto base original');
  }

  private async validarGarcons(restaurantId: number, ids: number[]) {
    if (!ids.length) return;
    const { data, error } = await this.supabase.client
      .from('garcons')
      .select('id')
      .eq('restaurant_id', restaurantId)
      .in('id', ids);
    if (error) throw error;
    if ((data ?? []).length !== new Set(ids).size) {
      throw new BadRequestException('Algum garçom selecionado não pertence a este restaurante');
    }
  }

  async criar(restaurantId: number, body: ImpressoraBody) {
    if (!body.nome || !body.setor) throw new BadRequestException('Nome e setor são obrigatórios');
    await this.planos.verificarLimiteImpressoras(restaurantId);

    if (body.ponto_preparo_base_id) {
      await this.validarPontoPreparoBase(restaurantId, body.ponto_preparo_base_id);
      if (!body.garcons_exclusivos_ids?.length) throw new BadRequestException('Ponto variante exclusiva precisa de ao menos 1 garçom');
    }
    if (body.garcons_exclusivos_ids?.length) await this.validarGarcons(restaurantId, body.garcons_exclusivos_ids);

    const { data, error } = await this.supabase.client
      .from('impressoras')
      .insert({
        restaurant_id: restaurantId,
        nome: body.nome,
        setor: body.setor,
        tipo_conexao: body.tipo_conexao ?? 'rede',
        endereco: body.endereco ?? null,
        nome_sistema: body.nome_sistema ?? null,
        ponto_preparo: body.ponto_preparo ?? false,
        icone: body.icone ?? 'ChefHat',
        ponto_preparo_base_id: body.ponto_preparo_base_id ?? null,
        garcons_exclusivos_ids: body.garcons_exclusivos_ids ?? [],
      })
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  private async garantirPertence(id: number, restaurantId: number) {
    const { data } = await this.supabase.client
      .from('impressoras')
      .select('id')
      .eq('id', id)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!data) throw new NotFoundException('Impressora não encontrada');
  }

  async atualizar(id: number, restaurantId: number, body: Partial<ImpressoraBody>) {
    await this.garantirPertence(id, restaurantId);

    if (body.ponto_preparo_base_id) {
      await this.validarPontoPreparoBase(restaurantId, body.ponto_preparo_base_id, id);
      if (!body.garcons_exclusivos_ids?.length) throw new BadRequestException('Ponto variante exclusiva precisa de ao menos 1 garçom');
    }
    if (body.garcons_exclusivos_ids?.length) await this.validarGarcons(restaurantId, body.garcons_exclusivos_ids);

    // Nunca repassar o body cru pro .update() — ImpressoraBody é interface, não
    // DTO validado, então um campo extra (ex. restaurant_id, token) no corpo da
    // requisição iria direto pro banco. Whitelist campo a campo, igual a criar().
    const campos: Record<string, any> = {};
    if (body.nome !== undefined) campos.nome = body.nome;
    if (body.setor !== undefined) campos.setor = body.setor;
    if (body.tipo_conexao !== undefined) campos.tipo_conexao = body.tipo_conexao;
    if (body.endereco !== undefined) campos.endereco = body.endereco;
    if (body.ativo !== undefined) campos.ativo = body.ativo;
    if (body.nome_sistema !== undefined) campos.nome_sistema = body.nome_sistema;
    if (body.ponto_preparo !== undefined) campos.ponto_preparo = body.ponto_preparo;
    if (body.icone !== undefined) campos.icone = body.icone;
    if (body.espaco_corte_linhas !== undefined) campos.espaco_corte_linhas = body.espaco_corte_linhas;
    if (body.espaco_inicio_linhas !== undefined) campos.espaco_inicio_linhas = body.espaco_inicio_linhas;
    if (body.ponto_preparo_base_id !== undefined) campos.ponto_preparo_base_id = body.ponto_preparo_base_id;
    if (body.garcons_exclusivos_ids !== undefined) campos.garcons_exclusivos_ids = body.garcons_exclusivos_ids;

    const { data, error } = await this.supabase.client
      .from('impressoras')
      .update(campos)
      .eq('id', id)
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async remover(id: number, restaurantId: number) {
    await this.garantirPertence(id, restaurantId);
    const { error } = await this.supabase.client.from('impressoras').delete().eq('id', id);
    if (error) throw error;
    return { ok: true };
  }

  // Gera um token novo pra essa impressora/setor sem mexer no token das demais
  // (cada tablet/tela de setor tem sua própria sessão de acesso ao KDS).
  async renovarToken(id: number, restaurantId: number) {
    await this.garantirPertence(id, restaurantId);
    const novoToken = crypto.randomUUID();
    const { data, error } = await this.supabase.client
      .from('impressoras')
      .update({ token: novoToken })
      .eq('id', id)
      .select('id, token')
      .single();
    if (error) throw error;
    return data;
  }
}
