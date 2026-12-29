import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { normalizarDominio, validarFormatoDominio, isDominioReservado } from '../common/dominio.util';
import { sanitizarBuscaOr } from '../common/postgrest.util';
import { CategoriasService } from '../categorias/categorias.service';
import { ProdutosService } from '../produtos/produtos.service';
import { PedidosService } from '../pedidos/pedidos.service';
import { GeocodingService } from '../motoboy/geocoding.service';
import { MotoboyService } from '../motoboy/motoboy.service';
import { EstoqueService } from '../estoque/estoque.service';
import { CombosService } from '../combos/combos.service';
import { PlanosService } from '../planos/planos.service';
import { aplicarEspacoCorte, aplicarEspacoInicio } from '../salao/espaco-corte.util';
import { RedisService } from '../redis/redis.service';
import { GarcomTurnoService } from '../salao/garcom-turno.service';
import { TelegramService } from '../telegram/telegram.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { EncryptionService } from '../common/encryption.service';
import { R2Service } from '../r2/r2.service';

const TTL_MINHA_EMPRESA = 15;

@Injectable()
export class RestauranteService {
  constructor(
    private supabase: SupabaseService,
    private categorias: CategoriasService,
    private produtos: ProdutosService,
    private pedidos: PedidosService,
    private geocoding: GeocodingService,
    private motoboyService: MotoboyService,
    private estoque: EstoqueService,
    private combosService: CombosService,
    private planos: PlanosService,
    private redis: RedisService,
    private garcomTurnoService: GarcomTurnoService,
    private telegram: TelegramService,
    private whatsapp: WhatsappService,
    private encryption: EncryptionService,
    private r2: R2Service,
  ) {}

  // Cacheada porque o header do painel (menu lateral) monta 3 hooks que bateriam
  // nessa rota em paralelo — cache-aside curto evita repetir as 3 queries a cada
  // navegação entre páginas de /restaurante/*. Mesmo padrão do catálogo público
  // (ver CatalogoController): sem invalidação manual, defasagem curta é aceitável.
  async minhaEmpresa(userId: string) {
    const cacheKey = `restaurante:minha-empresa:${userId}`;
    const cached = await this.redis.getJSON<any>(cacheKey);
    if (cached) return cached;

    const resultado = await this.buscarMinhaEmpresa(userId);
    await this.redis.setJSON(cacheKey, resultado, TTL_MINHA_EMPRESA);
    return resultado;
  }

  // Usado pelo portal de Cozinha/KDS por token (sem login de dono) pra saber se o
  // vocabulário deve ser "Cozinha"/"Preparo" (Restaurante) ou "Embalagem" (outros tipos).
  async tipoRestaurantePorId(restaurantId: number): Promise<boolean> {
    const [{ data: restaurante }, { data: tipoRestaurante }] = await Promise.all([
      this.supabase.client.from('restaurants').select('type_id').eq('id', restaurantId).maybeSingle(),
      this.supabase.client.from('establishment_types').select('id').eq('name', 'Restaurante').maybeSingle(),
    ]);
    return restaurante?.type_id === tipoRestaurante?.id;
  }

  private async buscarMinhaEmpresa(userId: string) {
    // payment_config nunca sai daqui em claro — tem rota própria mascarada
    // (GET /restaurante/config, ver getConfig() nesta mesma classe).
    const { data, error } = await this.supabase.client
      .from('restaurants')
      .select('id, name, address, state, city, neighborhood, cep, lat, lng, lat_ajustado_manualmente, logo_url, slug, custom_domain, custom_domain_status, custom_domain_motivo_recusa, business_hours, comissao_pct, type_id, modulo_delivery, modulo_salao, modulo_gdoor, modulo_favicon_personalizado, modulo_servicos, modulo_pagamento_manual, modulo_assistente_ia, auto_atendimento_habilitado, permite_frete_embutido, whatsapp, instagram_url, facebook_url, tiktok_url, despesas_fixas_pct, impostos_pct, boas_vindas_cliente_novo_ativo, mensagem_boas_vindas_cliente_novo, boas_vindas_cliente_retorno_ativo, mensagem_boas_vindas_cliente_retorno, created_at')
      .eq('user_id', userId)
      .maybeSingle();

    if (error) throw error;
    if (!data) throw new NotFoundException('Nenhum restaurante vinculado');

    const { data: tipoRestaurante } = await this.supabase.client
      .from('establishment_types')
      .select('id')
      .eq('name', 'Restaurante')
      .maybeSingle();

    const { data: pedidosData } = await this.supabase.client
      .from('orders')
      .select('id, total, status')
      .eq('restaurant_id', data.id);

    const entregues = (pedidosData ?? []).filter((p) => p.status === 'delivered');
    const pendentes = (pedidosData ?? []).filter((p) =>
      ['pending', 'confirmed', 'ready', 'out_for_delivery'].includes(p.status),
    );
    const faturamento = entregues.reduce((acc, p) => acc + (p.total ?? 0), 0);

    return {
      empresa: { ...data, tipo_restaurante: data.type_id === tipoRestaurante?.id },
      metricas: {
        total_pedidos: pedidosData?.length ?? 0,
        pedidos_pendentes: pendentes.length,
        pedidos_entregues: entregues.length,
        faturamento,
      },
    };
  }

  async meusPedidos(restaurantId: number, filtros: { status?: string; limite?: number }) {
    const resultado = await this.pedidos.listar({
      empresa_id: restaurantId,
      status: filtros.status,
      limite: filtros.limite ?? 50,
    });
    const idsDelivery = (resultado.pedidos ?? []).filter((p: any) => p.canal !== 'presencial').map((p: any) => p.id);
    const pracas = await this.pracasPorPedido(idsDelivery);
    resultado.pedidos = (resultado.pedidos ?? []).map((p: any) => (
      p.canal !== 'presencial' ? { ...p, pracas: pracas[p.id] ?? [] } : p
    ));
    return resultado;
  }

  async cancelarPedidoAdmin(restaurantId: number, pedidoId: number, motivo: string) {
    if (!motivo?.trim()) throw new BadRequestException('Motivo do cancelamento é obrigatório');

    const { data: pedido, error } = await this.supabase.client
      .from('orders')
      .select('id, status')
      .eq('id', pedidoId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();

    if (error) throw error;
    if (!pedido) throw new NotFoundException('Pedido não encontrado neste restaurante');
    if (pedido.status === 'canceled') throw new BadRequestException('Pedido já está cancelado');

    const { data, error: errUpd } = await this.supabase.client
      .from('orders')
      .update({ status: 'canceled', cancel_reason: motivo.trim(), updated_at: new Date().toISOString() })
      .eq('id', pedidoId)
      .eq('restaurant_id', restaurantId)
      .select('id, status, cancel_reason, total, updated_at')
      .single();

    if (errUpd) throw errUpd;

    // Cancelar o pedido só muda orders.status — sem isso, os itens continuam
    // 'enviado'/'preparando'/'pronto' e o pedido nunca some das telas de produção
    // (Cozinha/Bar/Produção/Ponto de Preparo), que filtram por status do ITEM, não do
    // pedido. Não mexe em item já 'entregue' (já saiu fisicamente, cancelar não desfaz).
    await this.supabase.client
      .from('order_items')
      .update({ status: 'cancelado', cancelado_em: new Date().toISOString() })
      .eq('order_id', pedidoId)
      .in('status', ['enviado', 'preparando', 'pronto']);

    await this.estoque.restaurarItensDoPedido(pedidoId);

    return data;
  }

  async atualizarStatusPedido(pedidoId: number, restaurantId: number, status: string) {
    const { data: pedido } = await this.supabase.client
      .from('orders')
      .select('id')
      .eq('id', pedidoId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();

    if (!pedido) throw new NotFoundException('Pedido não encontrado neste restaurante');

    return this.pedidos.atualizarStatus(pedidoId, status as any);
  }

  // Cliente combinou o pagamento por fora (contato direto) e o dono confirma no painel.
  // Isso poupa o motoboy de cobrar de novo na entrega (ver EntregaBarcode no app dele).
  async marcarPedidoPago(pedidoId: number, restaurantId: number) {
    const { data: pedido } = await this.supabase.client
      .from('orders')
      .select('id, status, pago_em')
      .eq('id', pedidoId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();

    if (!pedido) throw new NotFoundException('Pedido não encontrado neste restaurante');
    if (pedido.status === 'canceled') throw new BadRequestException('Pedido está cancelado');
    if (pedido.pago_em) return pedido;

    const { data, error } = await this.supabase.client
      .from('orders')
      .update({ pago_em: new Date().toISOString() })
      .eq('id', pedidoId)
      .select('id, status, pago_em')
      .single();

    if (error) throw error;
    return data;
  }

  // Painel de controle de entregas: tudo que está "em voo" agora (pronto aguardando
  // atribuição, indo buscar, ou já saiu pra entrega), com dados de quem está entregando.
  // Contador leve (head:true, sem trazer linha nenhuma) pro badge de "pedido novo" no
  // ícone/menu de Delivery — mesmo padrão do contarSolicitacoesPendentes de motoboy.
  // 'pending' é o único status que o app já trata como "chegou, ainda não foi visto"
  // (dashboard usa esse mesmo status pro alerta sonoro + flash de título da aba).
  async contarPedidosNovos(restaurantId: number) {
    const { count, error } = await this.supabase.client
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', restaurantId)
      .eq('status', 'pending')
      .eq('canal', 'delivery');
    if (error) throw error;
    return { count: count ?? 0 };
  }

  // Agrupa itens de delivery por praça (setor da impressora) e diz se aquela praça já
  // terminou tudo — usado nos painéis Delivery/Pedidos pra dar autonomia de ver "falta só
  // o Bar" sem precisar entrar pedido por pedido. Pedido sem item roteado ainda (recém
  // confirmed, antes do KDS existir) volta [] pra esse pedido — não é erro, é cedo demais.
  private async pracasPorPedido(orderIds: number[]): Promise<Record<number, { setor: string; pronto: boolean; itens: string[] }[]>> {
    if (!orderIds.length) return {};
    const { data } = await this.supabase.client
      .from('order_items')
      .select('order_id, quantity, status, products(name), impressoras(setor)')
      .in('order_id', orderIds)
      .not('impressora_id', 'is', null)
      .neq('status', 'cancelado');
    const porPedido: Record<number, { setor: string; pronto: boolean; itens: string[] }[]> = {};
    for (const it of (data ?? []) as any[]) {
      const setor = it.impressoras?.setor;
      if (!setor) continue;
      if (!porPedido[it.order_id]) porPedido[it.order_id] = [];
      let grupo = porPedido[it.order_id].find((g) => g.setor === setor);
      if (!grupo) { grupo = { setor, pronto: true, itens: [] }; porPedido[it.order_id].push(grupo); }
      if (it.status !== 'pronto') grupo.pronto = false;
      grupo.itens.push(`${it.quantity}x ${it.products?.name}`);
    }
    return porPedido;
  }

  async listarEntregas(
    restaurantId: number,
    filtros: { historico?: string; dataInicio?: string; dataFim?: string; pedido?: string; cliente?: string } = {},
  ) {
    const historico = filtros.historico === 'true';

    let q = this.supabase.client
      .from('orders')
      .select(
        'id, status, total, payment_method, motoboy_id, entrega_propria, motoboy_lat, motoboy_lng, motoboy_location_at, created_at, updated_at, customer_id',
      )
      .eq('restaurant_id', restaurantId);

    if (historico) {
      // Histórico usa 'updated_at' como data de referência: é o momento do último
      // update de status, que pra um pedido 'delivered' é quando foi entregue.
      q = q.eq('status', 'delivered');
      if (filtros.dataInicio) q = q.gte('updated_at', filtros.dataInicio);
      if (filtros.dataFim) q = q.lte('updated_at', filtros.dataFim);
      if (filtros.pedido) q = q.eq('id', Number(filtros.pedido) || 0);
      q = q.order('updated_at', { ascending: false }).limit(200);
    } else {
      q = q.in('status', ['ready', 'motoboy_collecting', 'out_for_delivery']).order('created_at', { ascending: true });
    }

    const { data, error } = await q;
    if (error) throw error;

    const motoboyIds = [...new Set((data ?? []).map((o) => o.motoboy_id).filter(Boolean))];
    const customerIds = [...new Set((data ?? []).map((o) => o.customer_id).filter(Boolean))];

    const [{ data: motoboys }, { data: customers }] = await Promise.all([
      motoboyIds.length
        ? this.supabase.client.from('motoboys').select('id, name, phone').in('id', motoboyIds)
        : Promise.resolve({ data: [] as any[] }),
      customerIds.length
        ? this.supabase.client.from('customers').select('id, name, address_json').in('id', customerIds)
        : Promise.resolve({ data: [] as any[] }),
    ]);
    const motoboyMap = Object.fromEntries((motoboys ?? []).map((m: any) => [m.id, m]));
    // address_json vem criptografado do banco — decifra aqui (endereço de
    // entrega mostrado pro dono/motoboy nessa tela).
    const customerMap = Object.fromEntries(
      (customers ?? []).map((c: any) => [c.id, { ...c, address_json: this.encryption.decryptJson(c.address_json) }]),
    );

    let entregas = (data ?? []).map((o) => ({
      ...o,
      motoboy: o.motoboy_id ? motoboyMap[o.motoboy_id] ?? null : null,
      cliente: o.customer_id ? customerMap[o.customer_id] ?? null : null,
    }));

    // Busca por nome de cliente filtra em memória pois o nome vem de uma
    // segunda tabela (customers), não dá pra fazer no mesmo .eq/.ilike do orders.
    if (historico && filtros.cliente?.trim()) {
      const termo = filtros.cliente.trim().toLowerCase();
      entregas = entregas.filter((e) => (e.cliente as any)?.name?.toLowerCase().includes(termo));
    }

    return { entregas };
  }

  async entregarPedidoProprio(
    pedidoId: number,
    restaurantId: number,
    entregaPagamento?: { metodo: string; dinheiro?: number; pix?: number },
  ) {
    return this.motoboyService.entregarProprio(pedidoId, restaurantId, entregaPagamento);
  }

  private async catIdsDoRestaurante(restaurantId: number): Promise<number[]> {
    const { data } = await this.supabase.client
      .from('categories')
      .select('id')
      .or(`restaurant_id.eq.${restaurantId},restaurant_id.is.null`);
    return (data ?? []).map((c: any) => c.id);
  }

  private async verificarProdutoDoRestaurante(produtoId: number, restaurantId: number) {
    const { data: prod } = await this.supabase.client
      .from('products').select('id, category_id, restaurant_id, tags').eq('id', produtoId).maybeSingle();
    if (!prod) throw new NotFoundException('Produto não encontrado');
    if (prod.restaurant_id !== restaurantId) throw new NotFoundException('Produto não pertence a este restaurante');
    return prod;
  }

  // ── Limite orgânico (grátis) por carrossel — ver MarketplaceBoostService.
  // Consultado direto aqui (sem injetar o módulo) pra não criar dependência
  // cruzada só por causa de 1 número em platform_settings. ──

  private async limiteOrganicoAtual(): Promise<number> {
    const { data } = await this.supabase.client
      .from('platform_settings').select('config').eq('id', 1).maybeSingle();
    return Number((data?.config as any)?.marketplace_organic_limit ?? 1);
  }

  // Só valida as tags que estão SENDO ADICIONADAS agora — uma tag que o
  // produto já tinha antes continua contando normal, não retroage se o admin
  // baixar o limite depois (mesmo espírito de verificarLimiteProdutos).
  private async validarLimiteOrganicoTags(restaurantId: number, tagsNovas: string[], produtoIdExcluir?: number) {
    if (tagsNovas.length === 0) return;
    const limite = await this.limiteOrganicoAtual();

    for (const tag of tagsNovas) {
      let query = this.supabase.client
        .from('products')
        .select('id', { count: 'exact', head: true })
        .eq('restaurant_id', restaurantId)
        .contains('tags', [tag]);
      if (produtoIdExcluir) query = query.neq('id', produtoIdExcluir);
      const { count, error } = await query;
      if (error) throw error;
      if ((count ?? 0) >= limite) {
        throw new ForbiddenException(
          `Limite de ${limite} produto(s) grátis na tag "${tag}" atingido — compre um pacote de destaque no marketplace pra aparecer além do orgânico, ou remova a tag de outro produto.`,
        );
      }
    }
  }

  private async validarLimiteOrganicoCombo(restaurantId: number) {
    const limite = await this.limiteOrganicoAtual();
    const { count, error } = await this.supabase.client
      .from('combos').select('id', { count: 'exact', head: true })
      .eq('restaurant_id', restaurantId).eq('is_active', true);
    if (error) throw error;
    if ((count ?? 0) >= limite) {
      throw new ForbiddenException(
        `Limite de ${limite} combo(s) ativo(s) atingido — compre um pacote de destaque no marketplace pra ter mais em evidência, ou desative outro combo primeiro.`,
      );
    }
  }

  async meusProdutos(restaurantId: number) {
    const { data, error } = await this.supabase.client
      .from('products')
      .select('id, name, description, price, preco_promo, preco_custo, image_url, is_active, category_id, grupo_id, restaurant_id, tags, destaque, impressora_id, quantidade_estoque, quantidade_minima, frete_embutido, frete_embutido_tipo, frete_embutido_valor_fixo, frete_embutido_percentual, frete_embutido_valor_km, frete_embutido_km_fallback, created_at, categorias:categories!products_category_id_fkey(name), grupo:categories!products_grupo_id_fkey(name), produto_adicionais(adicional_id)')
      .eq('restaurant_id', restaurantId)
      .order('destaque', { ascending: false })
      .order('name');

    if (error) throw error;
    // category_name/grupo_name direto no produto (igual ao endpoint do garçom)
    // pra telas com filtro/agrupamento não precisarem montar o map à parte.
    // grupo_id é sempre uma categoria PRÓPRIA do restaurante (nunca global) —
    // reaproveita a mesma tabela categories só que como "grupo" no cardápio
    // impresso (ver categorias/gerenciarGrupo abaixo).
    const produtos = (data ?? []).map((p: any) => {
      const { produto_adicionais, ...resto } = p;
      return {
        ...resto,
        category_name: p.categorias?.name ?? 'Outros',
        grupo_name: p.grupo?.name ?? null,
        adicionais_ids: (produto_adicionais ?? []).map((pa: any) => pa.adicional_id),
      };
    });
    return { produtos };
  }

  // Adicionais vinculados a um produto — sempre lista o que já existe cadastrado
  // pro restaurante (não confia em ids vindos do cliente) e filtra só os que
  // realmente pertencem a ele, ignorando o resto silenciosamente.
  private async sincronizarAdicionaisProduto(produtoId: number, restaurantId: number, adicionaisIds: number[]) {
    const { data: validos } = await this.supabase.client
      .from('adicionais').select('id').eq('restaurant_id', restaurantId).in('id', adicionaisIds);
    const idsValidos = (validos ?? []).map((a: any) => a.id);

    await this.supabase.client.from('produto_adicionais').delete().eq('product_id', produtoId);
    if (idsValidos.length === 0) return;

    const { error } = await this.supabase.client
      .from('produto_adicionais')
      .insert(idsValidos.map((adicionalId: number) => ({ product_id: produtoId, adicional_id: adicionalId })));
    if (error) throw error;
  }

  async criarProduto(
    restaurantId: number,
    body: {
      name: string; description?: string; price: number; image_url?: string;
      category_id: number; grupo_id?: number | null; tags?: string[]; preco_promo?: number; destaque?: boolean;
      impressora_id?: number; quantidade_estoque?: number; preco_custo?: number; quantidade_minima?: number;
      frete_embutido?: boolean; frete_embutido_tipo?: 'fixo' | 'percentual' | 'km';
      frete_embutido_valor_fixo?: number; frete_embutido_percentual?: number;
      frete_embutido_valor_km?: number; frete_embutido_km_fallback?: number;
      adicionais_ids?: number[];
    },
  ) {
    await this.planos.verificarLimiteProdutos(restaurantId);
    await this.validarLimiteOrganicoTags(restaurantId, body.tags ?? []);

    // Valida se a categoria é do restaurante ou global (restaurant_id IS NULL)
    const { data: cat } = await this.supabase.client
      .from('categories').select('id, restaurant_id').eq('id', body.category_id).maybeSingle();
    if (!cat) throw new NotFoundException('Categoria não encontrada');
    if (cat.restaurant_id !== null && cat.restaurant_id !== restaurantId)
      throw new NotFoundException('Categoria não pertence a este restaurante');

    // Grupo (cardápio impresso) é opcional, mas quando informado tem que ser
    // categoria PRÓPRIA do restaurante — nunca global, é o dono quem cria.
    if (body.grupo_id != null) {
      const { data: grupo } = await this.supabase.client
        .from('categories').select('id, restaurant_id').eq('id', body.grupo_id).maybeSingle();
      if (!grupo || grupo.restaurant_id !== restaurantId)
        throw new NotFoundException('Grupo não pertence a este restaurante');
    }

    const { data, error } = await this.supabase.client
      .from('products')
      .insert({
        name: body.name,
        description: body.description ?? null,
        price: body.price,
        preco_promo: body.preco_promo ?? null,
        image_url: body.image_url ?? null,
        category_id: body.category_id,
        grupo_id: body.grupo_id ?? null,
        restaurant_id: restaurantId,
        tags: body.tags ?? [],
        destaque: body.destaque ?? false,
        impressora_id: body.impressora_id ?? null,
        quantidade_estoque: body.quantidade_estoque ?? 0,
        preco_custo: body.preco_custo ?? 0,
        quantidade_minima: body.quantidade_minima ?? 0,
        frete_embutido: body.frete_embutido ?? false,
        frete_embutido_tipo: body.frete_embutido_tipo ?? null,
        frete_embutido_valor_fixo: body.frete_embutido_valor_fixo ?? null,
        frete_embutido_percentual: body.frete_embutido_percentual ?? null,
        frete_embutido_valor_km: body.frete_embutido_valor_km ?? null,
        frete_embutido_km_fallback: body.frete_embutido_km_fallback ?? null,
        is_active: true,
      })
      .select()
      .single();

    if (error) throw error;
    if (body.adicionais_ids !== undefined) {
      await this.sincronizarAdicionaisProduto(data.id, restaurantId, body.adicionais_ids ?? []);
    }
    return data;
  }

  // Importação em massa via JSON. Duplicado = mesmo nome (sem diferenciar
  // maiúscula/minúscula) já cadastrado nesta loja, ou repetido dentro do
  // próprio arquivo — nesses casos o item é ignorado, não dá erro geral.
  async importarProdutos(restaurantId: number, itens: any[]) {
    if (!Array.isArray(itens) || itens.length === 0) {
      throw new BadRequestException('Envie uma lista de produtos');
    }

    const { data: existentes, error: erroExistentes } = await this.supabase.client
      .from('products').select('name').eq('restaurant_id', restaurantId);
    if (erroExistentes) throw erroExistentes;
    const nomesExistentes = new Set((existentes ?? []).map((p: any) => String(p.name).trim().toLowerCase()));

    const { data: categoriasProprias, error: erroCategoriasProprias } = await this.supabase.client
      .from('categories').select('id, name').eq('restaurant_id', restaurantId);
    if (erroCategoriasProprias) throw erroCategoriasProprias;
    const { data: categoriasGlobais, error: erroCategoriasGlobais } = await this.supabase.client
      .from('categories').select('id, name').is('restaurant_id', null);
    if (erroCategoriasGlobais) throw erroCategoriasGlobais;

    const categoriaPorNome = new Map<string, number>();
    [...(categoriasProprias ?? []), ...(categoriasGlobais ?? [])].forEach((c: any) => {
      const chave = String(c.name).trim().toLowerCase();
      if (!categoriaPorNome.has(chave)) categoriaPorNome.set(chave, c.id);
    });

    const importados: string[] = [];
    const ignorados: { name: string; motivo: string }[] = [];

    for (const item of itens ?? []) {
      const nome = String(item?.name ?? '').trim();
      if (!nome) {
        ignorados.push({ name: String(item?.name ?? '(sem nome)'), motivo: 'nome ausente' });
        continue;
      }
      const chaveNome = nome.toLowerCase();
      if (nomesExistentes.has(chaveNome)) {
        ignorados.push({ name: nome, motivo: 'já existe um produto com esse nome' });
        continue;
      }
      const preco = Number(item?.price);
      if (item?.price == null || Number.isNaN(preco)) {
        ignorados.push({ name: nome, motivo: 'preço inválido' });
        continue;
      }
      const nomeCategoria = String(item?.category ?? item?.categoria ?? '').trim();
      if (!nomeCategoria) {
        ignorados.push({ name: nome, motivo: 'categoria ausente' });
        continue;
      }

      let categoryId = categoriaPorNome.get(nomeCategoria.toLowerCase());
      if (categoryId == null) {
        const { data: novaCategoria, error: erroCategoria } = await this.supabase.client
          .from('categories').insert({ name: nomeCategoria, restaurant_id: restaurantId }).select('id').single();
        if (erroCategoria) {
          ignorados.push({ name: nome, motivo: 'não foi possível criar a categoria' });
          continue;
        }
        categoryId = novaCategoria.id;
        categoriaPorNome.set(nomeCategoria.toLowerCase(), categoryId as number);
      }

      try {
        await this.planos.verificarLimiteProdutos(restaurantId);
      } catch {
        ignorados.push({ name: nome, motivo: 'limite de produtos do plano atingido' });
        continue;
      }

      const { error } = await this.supabase.client.from('products').insert({
        name: nome,
        description: item?.description ?? null,
        price: preco,
        preco_promo: item?.preco_promo != null ? Number(item.preco_promo) : null,
        image_url: item?.image_url ?? null,
        category_id: categoryId,
        restaurant_id: restaurantId,
        tags: Array.isArray(item?.tags) ? item.tags : [],
        destaque: !!item?.destaque,
        quantidade_estoque: item?.quantidade_estoque != null ? Number(item.quantidade_estoque) : 0,
        preco_custo: item?.preco_custo != null ? Number(item.preco_custo) : 0,
        quantidade_minima: item?.quantidade_minima != null ? Number(item.quantidade_minima) : 0,
        frete_embutido: !!item?.frete_embutido,
        frete_embutido_tipo: ['fixo', 'percentual', 'km'].includes(item?.frete_embutido_tipo) ? item.frete_embutido_tipo : null,
        frete_embutido_valor_fixo: item?.frete_embutido_valor_fixo != null ? Number(item.frete_embutido_valor_fixo) : null,
        frete_embutido_percentual: item?.frete_embutido_percentual != null ? Number(item.frete_embutido_percentual) : null,
        frete_embutido_valor_km: item?.frete_embutido_valor_km != null ? Number(item.frete_embutido_valor_km) : null,
        frete_embutido_km_fallback: item?.frete_embutido_km_fallback != null ? Number(item.frete_embutido_km_fallback) : null,
        is_active: true,
      });

      if (error) {
        ignorados.push({ name: nome, motivo: 'erro ao salvar' });
        continue;
      }

      nomesExistentes.add(chaveNome);
      importados.push(nome);
    }

    return { total: itens.length, importados: importados.length, nomes_importados: importados, ignorados };
  }

  async editarProduto(produtoId: number, restaurantId: number, body: any) {
    const prodAtual = await this.verificarProdutoDoRestaurante(produtoId, restaurantId);

    if (body.tags !== undefined) {
      const tagsAntigas = new Set(prodAtual.tags ?? []);
      const tagsNovas = (body.tags ?? []).filter((t: string) => !tagsAntigas.has(t));
      await this.validarLimiteOrganicoTags(restaurantId, tagsNovas, produtoId);
    }

    const update: any = {};
    if (body.name !== undefined) update.name = body.name;
    if (body.description !== undefined) update.description = body.description ?? null;
    if (body.price !== undefined) update.price = body.price;
    if (body.preco_promo !== undefined) update.preco_promo = body.preco_promo ?? null;
    if (body.image_url !== undefined) update.image_url = body.image_url ?? null;
    if (body.tags !== undefined) update.tags = body.tags;
    if (body.destaque !== undefined) update.destaque = body.destaque;
    if (body.impressora_id !== undefined) update.impressora_id = body.impressora_id ?? null;
    if (body.quantidade_estoque !== undefined) update.quantidade_estoque = body.quantidade_estoque;
    if (body.preco_custo !== undefined) update.preco_custo = body.preco_custo;
    if (body.quantidade_minima !== undefined) update.quantidade_minima = body.quantidade_minima;
    if (body.frete_embutido !== undefined) update.frete_embutido = body.frete_embutido;
    if (body.frete_embutido_tipo !== undefined) update.frete_embutido_tipo = body.frete_embutido_tipo;
    if (body.frete_embutido_valor_fixo !== undefined) update.frete_embutido_valor_fixo = body.frete_embutido_valor_fixo;
    if (body.frete_embutido_percentual !== undefined) update.frete_embutido_percentual = body.frete_embutido_percentual;
    if (body.frete_embutido_valor_km !== undefined) update.frete_embutido_valor_km = body.frete_embutido_valor_km;
    if (body.frete_embutido_km_fallback !== undefined) update.frete_embutido_km_fallback = body.frete_embutido_km_fallback;
    if (body.category_id !== undefined) {
      const { data: cat } = await this.supabase.client
        .from('categories').select('id, restaurant_id').eq('id', body.category_id).maybeSingle();
      if (!cat) throw new NotFoundException('Categoria não encontrada');
      if (cat.restaurant_id !== null && cat.restaurant_id !== restaurantId)
        throw new NotFoundException('Categoria não pertence a este restaurante');
      update.category_id = body.category_id;
    }
    if (body.grupo_id !== undefined) {
      if (body.grupo_id === null) {
        update.grupo_id = null;
      } else {
        const { data: grupo } = await this.supabase.client
          .from('categories').select('id, restaurant_id').eq('id', body.grupo_id).maybeSingle();
        if (!grupo || grupo.restaurant_id !== restaurantId)
          throw new NotFoundException('Grupo não pertence a este restaurante');
        update.grupo_id = body.grupo_id;
      }
    }

    const { data, error } = await this.supabase.client
      .from('products').update(update).eq('id', produtoId).select().single();
    if (error) throw error;
    if (body.adicionais_ids !== undefined) {
      await this.sincronizarAdicionaisProduto(produtoId, restaurantId, body.adicionais_ids ?? []);
    }
    return data;
  }

  async deletarProduto(produtoId: number, restaurantId: number) {
    await this.verificarProdutoDoRestaurante(produtoId, restaurantId);
    const { error } = await this.supabase.client.from('products').delete().eq('id', produtoId);
    if (error) throw error;
    return { ok: true };
  }

  async toggleProduto(produtoId: number, restaurantId: number, ativo: boolean) {
    await this.verificarProdutoDoRestaurante(produtoId, restaurantId);
    return this.produtos.toggleAtivo(produtoId, ativo);
  }

  // ── Combos ──────────────────────────────────────────────────────────────────

  // Não filtra por estoque aqui — essa listagem alimenta tanto a tela de gestão de
  // combos (dono precisa ver os inativos/sem estoque pra corrigir) quanto o picker
  // de venda (restaurante-salao filtra `disponivel` no client, igual já faz com produto).
  async meusCombos(restaurantId: number) {
    return { combos: await this.combosService.listarComDisponibilidade(restaurantId) };
  }

  async getComboDetalhe(comboId: number, restaurantId: number) {
    const { data: combo } = await this.supabase.client
      .from('combos').select('*').eq('id', comboId).eq('restaurant_id', restaurantId).maybeSingle();
    if (!combo) throw new NotFoundException('Combo não encontrado');

    const { data: items } = await this.supabase.client
      .from('combo_items')
      .select('id, quantity, product_id, preco_no_combo, products(id, name, price, image_url)')
      .eq('combo_id', comboId);

    return { ...combo, items: items ?? [] };
  }

  // Preço (R$) e Preço promo (R$) do combo NÃO vêm do client (Zero Trust) — são
  // calculados aqui a partir do preço real de cada produto (tabela `products`) e do
  // `preco_no_combo` que o dono escolheu pra cada item (o que ele decide cobrar por
  // aquele produto especificamente dentro do combo).
  private async calcularPrecosCombo(restaurantId: number, items: { product_id: number; quantity: number; preco_no_combo: number }[]) {
    if (!items?.length) throw new BadRequestException('Adicione pelo menos 1 produto ao combo');

    const prodIds = items.map((i) => i.product_id);
    const { data: produtos } = await this.supabase.client
      .from('products').select('id, price').eq('restaurant_id', restaurantId).in('id', prodIds);
    const prodMap = Object.fromEntries((produtos ?? []).map((p) => [p.id, p]));

    let precoTotal = 0;
    let precoPromoTotal = 0;
    for (const item of items) {
      const prod = prodMap[item.product_id];
      if (!prod) throw new BadRequestException(`Produto ${item.product_id} não encontrado`);
      if (item.preco_no_combo == null || item.preco_no_combo < 0) {
        throw new BadRequestException('Informe o valor cobrado no combo pra cada produto');
      }
      precoTotal += prod.price * item.quantity;
      precoPromoTotal += item.preco_no_combo * item.quantity;
    }

    return {
      price: parseFloat(precoTotal.toFixed(2)),
      preco_promo: parseFloat(precoPromoTotal.toFixed(2)),
    };
  }

  async criarCombo(restaurantId: number, body: {
    name: string; description?: string;
    image_url?: string; destaque?: boolean; items: { product_id: number; quantity: number; preco_no_combo: number }[];
  }) {
    await this.validarLimiteOrganicoCombo(restaurantId);
    const { price, preco_promo } = await this.calcularPrecosCombo(restaurantId, body.items);

    const { data: combo, error } = await this.supabase.client
      .from('combos')
      .insert({
        restaurant_id: restaurantId,
        name: body.name,
        description: body.description ?? null,
        price,
        preco_promo,
        image_url: body.image_url ?? null,
        destaque: body.destaque ?? false,
        is_active: true,
      })
      .select()
      .single();
    if (error) throw error;

    await this.supabase.client.from('combo_items').insert(
      body.items.map((i) => ({ combo_id: combo.id, product_id: i.product_id, quantity: i.quantity, preco_no_combo: i.preco_no_combo })),
    );

    return this.getComboDetalhe(combo.id, restaurantId);
  }

  async editarCombo(comboId: number, restaurantId: number, body: any) {
    const { data: existing } = await this.supabase.client
      .from('combos').select('id').eq('id', comboId).eq('restaurant_id', restaurantId).maybeSingle();
    if (!existing) throw new NotFoundException('Combo não encontrado');

    const update: any = {};
    if (body.name !== undefined) update.name = body.name;
    if (body.description !== undefined) update.description = body.description ?? null;
    if (body.image_url !== undefined) update.image_url = body.image_url ?? null;
    if (body.destaque !== undefined) update.destaque = body.destaque;
    if (body.is_active !== undefined) update.is_active = body.is_active;

    if (Array.isArray(body.items)) {
      const { price, preco_promo } = await this.calcularPrecosCombo(restaurantId, body.items);
      update.price = price;
      update.preco_promo = preco_promo;
    }

    if (Object.keys(update).length > 0) {
      const { error } = await this.supabase.client.from('combos').update(update).eq('id', comboId);
      if (error) throw error;
    }

    if (Array.isArray(body.items)) {
      await this.supabase.client.from('combo_items').delete().eq('combo_id', comboId);
      await this.supabase.client.from('combo_items').insert(
        body.items.map((i: any) => ({ combo_id: comboId, product_id: i.product_id, quantity: i.quantity, preco_no_combo: i.preco_no_combo })),
      );
    }

    return this.getComboDetalhe(comboId, restaurantId);
  }

  async deletarCombo(comboId: number, restaurantId: number) {
    const { data: existing } = await this.supabase.client
      .from('combos').select('id').eq('id', comboId).eq('restaurant_id', restaurantId).maybeSingle();
    if (!existing) throw new NotFoundException('Combo não encontrado');
    const { error } = await this.supabase.client.from('combos').delete().eq('id', comboId);
    if (error) throw error;
    return { ok: true };
  }

  async minhasCategorias(restaurantId: number) {
    return this.categorias.listarPorEmpresa(restaurantId);
  }

  async criarCategoria(restaurantId: number, body: { name: string; kind?: 'categoria' | 'grupo' }) {
    return this.categorias.criar({ name: body.name, restaurant_id: restaurantId, kind: body.kind });
  }

  async deletarCategoria(categoriaId: number, restaurantId: number) {
    const { data } = await this.supabase.client
      .from('categories').select('id').eq('id', categoriaId).eq('restaurant_id', restaurantId).maybeSingle();
    if (!data) throw new NotFoundException('Categoria não encontrada neste restaurante');
    return this.categorias.remover(categoriaId);
  }

  async editarCategoria(categoriaId: number, restaurantId: number, name: string) {
    const { data } = await this.supabase.client
      .from('categories').select('id').eq('id', categoriaId).eq('restaurant_id', restaurantId).maybeSingle();
    if (!data) throw new NotFoundException('Categoria não encontrada neste restaurante');
    if (!name?.trim()) throw new BadRequestException('Nome não pode ser vazio');
    return this.categorias.atualizar(categoriaId, { name: name.trim() });
  }

  // ── Adicionais ──────────────────────────────────────────────────────────────

  async listarAdicionais(restaurantId: number) {
    const { data, error } = await this.supabase.client
      .from('adicionais')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .order('name');
    if (error) throw error;
    return { adicionais: data ?? [] };
  }

  async criarAdicional(restaurantId: number, body: { name: string; price: number }) {
    if (!body?.name?.trim()) throw new BadRequestException('Nome não pode ser vazio');
    const { data, error } = await this.supabase.client
      .from('adicionais')
      .insert({ restaurant_id: restaurantId, name: body.name.trim(), price: body.price ?? 0 })
      .select()
      .single();
    if (error) throw error;
    return data;
  }

  async editarAdicional(adicionalId: number, restaurantId: number, body: { name?: string; price?: number; is_active?: boolean }) {
    const { data: atual } = await this.supabase.client
      .from('adicionais').select('id').eq('id', adicionalId).eq('restaurant_id', restaurantId).maybeSingle();
    if (!atual) throw new NotFoundException('Adicional não encontrado neste restaurante');

    const update: any = {};
    if (body.name !== undefined) {
      if (!body.name.trim()) throw new BadRequestException('Nome não pode ser vazio');
      update.name = body.name.trim();
    }
    if (body.price !== undefined) update.price = body.price;
    if (body.is_active !== undefined) update.is_active = body.is_active;

    const { data, error } = await this.supabase.client
      .from('adicionais').update(update).eq('id', adicionalId).select().single();
    if (error) throw error;
    return data;
  }

  async removerAdicional(adicionalId: number, restaurantId: number) {
    const { data: atual } = await this.supabase.client
      .from('adicionais').select('id').eq('id', adicionalId).eq('restaurant_id', restaurantId).maybeSingle();
    if (!atual) throw new NotFoundException('Adicional não encontrado neste restaurante');
    const { error } = await this.supabase.client.from('adicionais').delete().eq('id', adicionalId);
    if (error) throw error;
    return { ok: true };
  }

  // Observação por categoria (cardápio impresso) — sempre desta loja, mesmo
  // quando a categoria é da plataforma (compartilhada entre restaurantes).
  async observacoesCategorias(restaurantId: number) {
    const { data, error } = await this.supabase.client
      .from('category_observacoes')
      .select('category_id, observacao')
      .eq('restaurant_id', restaurantId);
    if (error) throw error;
    return { observacoes: data ?? [] };
  }

  async salvarObservacaoCategoria(restaurantId: number, categoryId: number, observacao: string) {
    const texto = (observacao ?? '').trim();
    if (!texto) {
      const { error } = await this.supabase.client
        .from('category_observacoes')
        .delete()
        .eq('restaurant_id', restaurantId)
        .eq('category_id', categoryId);
      if (error) throw error;
      return { ok: true };
    }

    const { error } = await this.supabase.client
      .from('category_observacoes')
      .upsert(
        { restaurant_id: restaurantId, category_id: categoryId, observacao: texto, atualizado_em: new Date().toISOString() },
        { onConflict: 'restaurant_id,category_id' },
      );
    if (error) throw error;
    return { ok: true };
  }

  async listarClientes(restaurantId: number, filtros: { busca?: string; limite?: number }) {
    // Busca IDs dos clientes vinculados a este restaurante
    const { data: crRows, error: crErr } = await this.supabase.client
      .from('customer_restaurants')
      .select('customer_id')
      .eq('restaurant_id', restaurantId);

    if (crErr) throw crErr;
    const customerIds = (crRows ?? []).map((r) => r.customer_id);
    if (customerIds.length === 0) return { clientes: [], total: 0 };

    // Busca dados dos clientes com filtro opcional
    let q = this.supabase.client
      .from('customers')
      .select('id, name, email, phone_e164, notes, user_id, created_at')
      .in('id', customerIds)
      .order('name');

    if (filtros.busca) {
      const busca = sanitizarBuscaOr(filtros.busca);
      q = q.or(`name.ilike.%${busca}%,email.ilike.%${busca}%,phone_e164.ilike.%${busca}%`);
    }
    if (filtros.limite) q = q.limit(filtros.limite);

    const { data: clientes, error: cErr } = await q;
    if (cErr) throw cErr;

    if (!clientes?.length) return { clientes: [], total: 0 };

    // Busca estatísticas de pedidos por cliente neste restaurante
    const ids = clientes.map((c) => c.id);
    const { data: pedidos } = await this.supabase.client
      .from('orders')
      .select('customer_id, total, created_at')
      .eq('restaurant_id', restaurantId)
      .in('customer_id', ids)
      .neq('status', 'canceled');

    const statsMap: Record<number, { count: number; total: number; ultimo: string | null }> = {};
    for (const p of pedidos ?? []) {
      if (!statsMap[p.customer_id]) statsMap[p.customer_id] = { count: 0, total: 0, ultimo: null };
      statsMap[p.customer_id].count++;
      statsMap[p.customer_id].total += parseFloat(p.total);
      if (!statsMap[p.customer_id].ultimo || p.created_at > (statsMap[p.customer_id].ultimo as string)) {
        statsMap[p.customer_id].ultimo = p.created_at;
      }
    }

    const result = clientes.map((c) => ({
      ...c,
      pedidos_count: statsMap[c.id]?.count ?? 0,
      total_gasto: statsMap[c.id]?.total ?? 0,
      ultimo_pedido: statsMap[c.id]?.ultimo ?? null,
    }));

    return { clientes: result, total: result.length };
  }

  async criarCliente(
    restaurantId: number,
    body: { name: string; email?: string; phone_e164?: string; notes?: string },
  ) {
    const { data, error } = await this.supabase.client
      .from('customers')
      .insert({
        name: body.name,
        email: body.email ?? null,
        phone_e164: body.phone_e164 ?? null,
        notes: body.notes ?? null,
      })
      .select()
      .single();

    if (error) throw error;

    // Vincula ao restaurante
    await this.supabase.client
      .from('customer_restaurants')
      .insert({ customer_id: data.id, restaurant_id: restaurantId })
      .throwOnError();

    return data;
  }

  async atualizarCliente(
    clienteId: number,
    restaurantId: number,
    body: Partial<{ name: string; email: string; phone_e164: string; notes: string }>,
  ) {
    // Verifica vínculo com o restaurante
    const { data: cr } = await this.supabase.client
      .from('customer_restaurants')
      .select('customer_id')
      .eq('customer_id', clienteId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();

    if (!cr) throw new NotFoundException('Cliente não encontrado neste restaurante');

    // body é Partial<{...}> — tipo TS puro, não classe validada — nunca
    // repassar cru pro .update() (mesmo padrão de fix já usado em B2/B7/B10).
    const campos: Record<string, any> = { updated_at: new Date().toISOString() };
    if (body.name !== undefined) campos.name = body.name;
    if (body.email !== undefined) campos.email = body.email;
    if (body.phone_e164 !== undefined) campos.phone_e164 = body.phone_e164;
    if (body.notes !== undefined) campos.notes = body.notes;

    const { data, error } = await this.supabase.client
      .from('customers')
      .update(campos)
      .eq('id', clienteId)
      .select()
      .single();

    if (error) throw error;
    // .select() sem colunas devolve a linha inteira — cpf_cnpj/address_json vêm criptografados.
    return {
      ...data,
      cpf_cnpj: this.encryption.decryptNullable((data as any).cpf_cnpj ?? null),
      address_json: this.encryption.decryptJson((data as any).address_json ?? null),
    };
  }

  // Histórico + métricas de gosto/frequência de um cliente neste restaurante — cobre
  // pedidos de delivery E comandas do salão (mesmo customer_id, ver salao.service.ts
  // resolverOuCriarClienteComanda), unificando os dois canais numa visão só.
  async detalheCliente(clienteId: number, restaurantId: number) {
    const { data: cr } = await this.supabase.client
      .from('customer_restaurants')
      .select('customer_id')
      .eq('customer_id', clienteId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!cr) throw new NotFoundException('Cliente não encontrado neste restaurante');

    const { data: cliente, error: errCliente } = await this.supabase.client
      .from('customers')
      .select('id, name, email, phone_e164, notes, created_at')
      .eq('id', clienteId)
      .single();
    if (errCliente) throw errCliente;

    const { data: pedidosRaw, error: errPedidos } = await this.supabase.client
      .from('orders')
      .select(
        'id, canal, status, total, payment_method, created_at, numero_comanda, mesa_id, ' +
        'mesas(numero, nome), ' +
        'order_items(quantity, unit_price, combo_nome, product_id, products(name, category_id, categories!products_category_id_fkey(name)))',
      )
      .eq('restaurant_id', restaurantId)
      .eq('customer_id', clienteId)
      .order('created_at', { ascending: false });
    if (errPedidos) throw errPedidos;

    const pedidos = (pedidosRaw ?? []) as any[];

    // "Concluído" pra fins de métrica/gosto: delivery entregue, ou comanda paga —
    // pedido cancelado/ainda em aberto não representa consumo de verdade.
    const concluido = (p: any) =>
      p.canal === 'presencial' ? p.status === 'paga' : p.status === 'delivered';
    const concluidos = pedidos.filter(concluido);

    const totalGasto = concluidos.reduce((acc, p) => acc + parseFloat(p.total), 0);
    const pedidosCount = concluidos.length;
    const ticketMedio = pedidosCount ? totalGasto / pedidosCount : 0;

    const datasOrdenadas = concluidos
      .map((p) => new Date(p.created_at).getTime())
      .sort((a, b) => a - b);
    const primeiroPedido = datasOrdenadas.length ? new Date(datasOrdenadas[0]).toISOString() : null;
    const ultimoPedido = datasOrdenadas.length ? new Date(datasOrdenadas[datasOrdenadas.length - 1]).toISOString() : null;

    let frequenciaMediaDias: number | null = null;
    if (datasOrdenadas.length > 1) {
      const totalDias = (datasOrdenadas[datasOrdenadas.length - 1] - datasOrdenadas[0]) / 86400000;
      frequenciaMediaDias = parseFloat((totalDias / (datasOrdenadas.length - 1)).toFixed(1));
    }

    const porCanal: Record<string, { count: number; total: number }> = {};
    for (const p of concluidos) {
      const canal = p.canal === 'presencial' ? 'presencial' : 'delivery';
      if (!porCanal[canal]) porCanal[canal] = { count: 0, total: 0 };
      porCanal[canal].count++;
      porCanal[canal].total += parseFloat(p.total);
    }
    for (const canal of Object.keys(porCanal)) {
      porCanal[canal].total = parseFloat(porCanal[canal].total.toFixed(2));
    }

    // Gosto do cliente: produto (comida ou bebida, sem distinguir por nome já que a
    // categorização é livre por restaurante) e categoria mais consumidos por quantidade.
    const produtoMap = new Map<string, number>();
    const categoriaMap = new Map<string, number>();
    for (const p of concluidos) {
      for (const item of (p.order_items ?? []) as any[]) {
        const nomeProduto = item.products?.name ?? item.combo_nome ?? 'Produto removido';
        produtoMap.set(nomeProduto, (produtoMap.get(nomeProduto) ?? 0) + item.quantity);
        const nomeCategoria = item.products?.categories?.name;
        if (nomeCategoria) categoriaMap.set(nomeCategoria, (categoriaMap.get(nomeCategoria) ?? 0) + item.quantity);
      }
    }
    const produtosFavoritos = [...produtoMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([nome, quantidade]) => ({ nome, quantidade }));
    const categoriasFavoritas = [...categoriaMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([nome, quantidade]) => ({ nome, quantidade }));

    // Histórico completo (todos os status, inclusive cancelado/em aberto) — só as
    // métricas acima que filtram por "concluído", a lista é pro dono ver o quadro todo.
    const historico = pedidos.map((p) => ({
      id: p.id,
      canal: p.canal === 'presencial' ? 'presencial' : 'delivery',
      status: p.status,
      total: parseFloat(p.total),
      payment_method: p.payment_method,
      created_at: p.created_at,
      numero_comanda: p.numero_comanda,
      mesa: p.mesas ? `Mesa ${p.mesas.numero}${p.mesas.nome ? ' - ' + p.mesas.nome : ''}` : null,
      itens: (p.order_items ?? []).map((i: any) => ({
        nome: i.products?.name ?? i.combo_nome ?? 'Produto removido',
        quantidade: i.quantity,
      })),
    }));

    return {
      cliente,
      metricas: {
        pedidos_count: pedidosCount,
        total_gasto: parseFloat(totalGasto.toFixed(2)),
        ticket_medio: parseFloat(ticketMedio.toFixed(2)),
        primeiro_pedido: primeiroPedido,
        ultimo_pedido: ultimoPedido,
        frequencia_media_dias: frequenciaMediaDias,
        por_canal: porCanal,
      },
      produtos_favoritos: produtosFavoritos,
      categorias_favoritas: categoriasFavoritas,
      historico,
    };
  }

  async updateEmpresa(
    restaurantId: number,
    body: { name?: string; address?: string; state?: string; city?: string; neighborhood?: string; cep?: string; logo_url?: string; slug?: string; instagram_url?: string; facebook_url?: string; tiktok_url?: string; despesas_fixas_pct?: number; impostos_pct?: number; boas_vindas_cliente_novo_ativo?: boolean; mensagem_boas_vindas_cliente_novo?: string; boas_vindas_cliente_retorno_ativo?: boolean; mensagem_boas_vindas_cliente_retorno?: string },
  ) {
    const campos: Record<string, any> = { updated_at: new Date().toISOString() };
    if (body.name !== undefined) campos.name = body.name;
    if (body.despesas_fixas_pct !== undefined) campos.despesas_fixas_pct = body.despesas_fixas_pct;
    if (body.impostos_pct !== undefined) campos.impostos_pct = body.impostos_pct;
    if (body.boas_vindas_cliente_novo_ativo !== undefined) campos.boas_vindas_cliente_novo_ativo = body.boas_vindas_cliente_novo_ativo;
    if (body.mensagem_boas_vindas_cliente_novo !== undefined) campos.mensagem_boas_vindas_cliente_novo = body.mensagem_boas_vindas_cliente_novo;
    if (body.boas_vindas_cliente_retorno_ativo !== undefined) campos.boas_vindas_cliente_retorno_ativo = body.boas_vindas_cliente_retorno_ativo;
    if (body.mensagem_boas_vindas_cliente_retorno !== undefined) campos.mensagem_boas_vindas_cliente_retorno = body.mensagem_boas_vindas_cliente_retorno;
    if (body.address !== undefined) campos.address = body.address;
    if (body.state !== undefined) campos.state = body.state;
    if (body.city !== undefined) campos.city = body.city;
    if (body.neighborhood !== undefined) campos.neighborhood = body.neighborhood;
    if (body.cep !== undefined) campos.cep = body.cep ? body.cep.replace(/\D/g, '') : null;
    if (body.logo_url !== undefined) campos.logo_url = body.logo_url;
    if (body.instagram_url !== undefined) campos.instagram_url = body.instagram_url.trim() || null;
    if (body.facebook_url !== undefined) campos.facebook_url = body.facebook_url.trim() || null;
    if (body.tiktok_url !== undefined) campos.tiktok_url = body.tiktok_url.trim() || null;
    if (body.slug !== undefined) {
      const slug = body.slug.trim().toLowerCase();
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length < 3 || slug.length > 60) {
        throw new BadRequestException('Link inválido. Use só letras minúsculas, números e hífen (mín. 3 caracteres), sem começar/terminar com hífen.');
      }
      campos.slug = slug;
    }

    const { data, error } = await this.supabase.client
      .from('restaurants')
      .update(campos)
      .eq('id', restaurantId)
      .select('id, name, address, state, city, neighborhood, cep, logo_url, slug, lat_ajustado_manualmente, instagram_url, facebook_url, tiktok_url')
      .maybeSingle();

    if (error) {
      if ((error as any).code === '23505') {
        throw new ConflictException('Esse link já está em uso por outro estabelecimento.');
      }
      throw error;
    }

    // Geocodifica em background (best-effort) sempre que algum campo de endereço mudou —
    // usa o endereço completo (rua + bairro + cidade + estado + cep), não só o campo livre
    // "address" sozinho, que sem cidade/estado o Nominatim geocodificava impreciso/errado
    // (ex: rua comum sem contexto de cidade cai em outro município, filtro por raio nunca
    // encontrava o próprio restaurante). Nunca falha o save do endereço por causa disso.
    // Pula se o dono já ajustou o pino manualmente no mapa — geocode automático não pode
    // sobrescrever silenciosamente uma localização que ele calibrou de propósito.
    if (
      !data?.lat_ajustado_manualmente &&
      (body.address !== undefined || body.state !== undefined || body.city !== undefined || body.neighborhood !== undefined || body.cep !== undefined)
    ) {
      this.geocodificarEndereco(restaurantId, {
        address: data?.address ?? null,
        neighborhood: data?.neighborhood ?? null,
        city: data?.city ?? null,
        state: data?.state ?? null,
        cep: data?.cep ?? null,
      }).catch(() => {});
    }

    return data;
  }

  // Pino arrastado manualmente no mapa (ver EnderecoCard) — sobrescreve o geocode
  // automático do Nominatim, que erra rooftop-level em endereço brasileiro fora de
  // área bem mapeada. Fica marcado como ajuste manual: futuras edições de endereço
  // não voltam a sobrescrever essa coordenada calibrada (ver updateEmpresa acima).
  async atualizarLocalizacaoManual(restaurantId: number, lat: number, lng: number) {
    if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
      throw new BadRequestException('Latitude/longitude inválidas.');
    }
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      throw new BadRequestException('Latitude/longitude fora do intervalo válido.');
    }

    const { data, error } = await this.supabase.client
      .from('restaurants')
      .update({
        lat,
        lng,
        lat_ajustado_manualmente: true,
        geocode_falhou: false,
        geocoded_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', restaurantId)
      .select('id, lat, lng, lat_ajustado_manualmente')
      .maybeSingle();

    if (error) throw error;
    return data;
  }

  async atualizarDominio(restaurantId: number, customDomain: string | null | undefined) {
    let valor: string | null = null;

    if (customDomain != null && customDomain.trim() !== '') {
      valor = normalizarDominio(customDomain);
      if (!validarFormatoDominio(valor)) {
        throw new BadRequestException('Domínio inválido. Use o formato "seusite.com", sem http:// ou barras.');
      }
      if (isDominioReservado(valor)) {
        throw new BadRequestException('Esse domínio é reservado da plataforma e não pode ser usado.');
      }
    }

    const { data, error } = await this.supabase.client
      .from('restaurants')
      .update({ custom_domain: valor, updated_at: new Date().toISOString() })
      .eq('id', restaurantId)
      .select('id, custom_domain')
      .maybeSingle();

    if (error) {
      if ((error as any).code === '23505') {
        throw new ConflictException('Este domínio já está em uso por outro estabelecimento.');
      }
      throw error;
    }

    return data;
  }

  async solicitarRevisaoDominio(restaurantId: number) {
    const { data: atual } = await this.supabase.client
      .from('restaurants')
      .select('custom_domain')
      .eq('id', restaurantId)
      .maybeSingle();

    if (!atual?.custom_domain) {
      throw new BadRequestException('Salve um domínio antes de enviar a solicitação.');
    }

    const { data, error } = await this.supabase.client
      .from('restaurants')
      .update({
        custom_domain_status: 'pendente',
        custom_domain_solicitado_em: new Date().toISOString(),
        custom_domain_motivo_recusa: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', restaurantId)
      .select('id, custom_domain, custom_domain_status')
      .maybeSingle();

    if (error) throw error;
    return data;
  }

  private async geocodificarEndereco(
    restaurantId: number,
    partes: { address: string | null; neighborhood: string | null; city: string | null; state: string | null; cep: string | null },
  ) {
    const texto = [partes.address, partes.neighborhood, partes.city, partes.state, partes.cep].filter(Boolean).join(', ');
    const coords = await this.geocoding.geocodeEndereco(texto);
    await this.supabase.client
      .from('restaurants')
      .update({
        lat: coords?.lat ?? null,
        lng: coords?.lng ?? null,
        geocoded_at: new Date().toISOString(),
        geocode_falhou: !coords,
      })
      .eq('id', restaurantId);
  }

  async getAparencia(restaurantId: number) {
    const { data } = await this.supabase.client
      .from('restaurants')
      .select('aparencia')
      .eq('id', restaurantId)
      .maybeSingle();
    return (data?.aparencia ?? {}) as Record<string, any>;
  }

  // Campos aceitos no blob JSONB `aparencia` — controller expõe body: any
  // (chamado também internamente com literais como { aberto }), então nunca
  // fazer merge cru: um campo extra no JSON vira config persistida sem controle.
  private static readonly CAMPOS_APARENCIA = [
    'logo_url', 'descricao', 'background_url', 'background_color', 'background_gradient_from', 'background_gradient_to', 'background_opacity', 'banner_url', 'carousel_images', 'aberto',
  ] as const;

  async updateAparencia(restaurantId: number, body: Record<string, any>) {
    const { data: atual } = await this.supabase.client
      .from('restaurants')
      .select('aparencia')
      .eq('id', restaurantId)
      .maybeSingle();

    const campos: Record<string, any> = {};
    for (const campo of RestauranteService.CAMPOS_APARENCIA) {
      if (body[campo] !== undefined) campos[campo] = body[campo];
    }
    const nova = { ...(atual?.aparencia ?? {}), ...campos };

    const { error } = await this.supabase.client
      .from('restaurants')
      .update({ aparencia: nova, updated_at: new Date().toISOString() })
      .eq('id', restaurantId);

    if (error) throw error;
    return nova;
  }

  private cacheKeyCardapioImpresso(restaurantId: number) {
    return `restaurante:cardapio-impresso-config:${restaurantId}`;
  }

  async getCardapioImpressoConfig(restaurantId: number) {
    const cacheKey = this.cacheKeyCardapioImpresso(restaurantId);
    const cached = await this.redis.getJSON<Record<string, any>>(cacheKey);
    if (cached) return cached;

    const { data } = await this.supabase.client
      .from('restaurants')
      .select('cardapio_impresso_config')
      .eq('id', restaurantId)
      .maybeSingle();
    const resultado = (data?.cardapio_impresso_config ?? {}) as Record<string, any>;

    await this.redis.setJSON(cacheKey, resultado, TTL_MINHA_EMPRESA);
    return resultado;
  }

  // Campos aceitos no blob JSONB `cardapio_impresso_config` — mesma regra de
  // whitelist manual da `aparencia`, nunca merge cru do body.
  private static readonly CAMPOS_CARDAPIO_IMPRESSO = [
    'usar_logo', 'rodape', 'observacao_geral', 'imagem_fundo', 'ocultar_titulo_categoria',
    'ordem_categorias', 'ordem_grupos', 'fonte_item_px', 'fonte_titulo_px', 'fonte_nome_restaurante_px',
    'fonte_descricao_px', 'produtos_excluidos', 'layout_colunas',
  ] as const;

  async updateCardapioImpressoConfig(restaurantId: number, body: Record<string, any>) {
    const { data: atual } = await this.supabase.client
      .from('restaurants')
      .select('cardapio_impresso_config')
      .eq('id', restaurantId)
      .maybeSingle();

    const campos: Record<string, any> = {};
    for (const campo of RestauranteService.CAMPOS_CARDAPIO_IMPRESSO) {
      if (body[campo] !== undefined) campos[campo] = body[campo];
    }
    const nova = { ...(atual?.cardapio_impresso_config ?? {}), ...campos };

    const { error } = await this.supabase.client
      .from('restaurants')
      .update({ cardapio_impresso_config: nova, updated_at: new Date().toISOString() })
      .eq('id', restaurantId);

    if (error) throw error;
    await this.redis.setJSON(this.cacheKeyCardapioImpresso(restaurantId), nova, TTL_MINHA_EMPRESA);
    return nova;
  }

  async getConfig(restaurantId: number) {
    const { data } = await this.supabase.client
      .from('restaurants')
      .select(
        'payment_config, pagamento_manual, frete_motoboy, usa_motoboy, permite_retirada_balcao, somente_retirada, permite_frete_embutido, motoboy_comissao_tipo, motoboy_comissao_valor_fixo, motoboy_comissao_percentual, motoboy_comissao_valor_km, motoboy_comissao_km_fallback, km_incluso_frete, valor_km_excedente, raio_maximo_entrega_km, geocode_falhou, gorjeta_percentual, taxa_cartao_percentual, salao_modo, recibo_impressora_id, sangria_acrescimo_impressora_id, auto_atendimento_habilitado',
      )
      .eq('id', restaurantId)
      .maybeSingle();

    const cfg = (data?.payment_config ?? {}) as Record<string, any>;

    return {
      pagbank_sandbox: cfg.pagbank_sandbox ?? true,
      pagbank_webhook_url: cfg.pagbank_webhook_url ?? '',
      pagbank_token_masked: cfg.pagbank_token
        ? `${'•'.repeat(8)}${String(cfg.pagbank_token).slice(-4)}`
        : null,
      pagbank_seller_account_id: cfg.pagbank_seller_account_id ?? '',
      configurado: !!cfg.pagbank_token,
      pagamento_manual: !!data?.pagamento_manual,
      split_ativo: !!(cfg.pagbank_seller_account_id),
      taxa_pagbank_percent: cfg.taxa_pagbank_percent ?? null,
      chave_pix: cfg.chave_pix ?? null,
      frete_motoboy: parseFloat(data?.frete_motoboy ?? 0),
      usa_motoboy: data?.usa_motoboy ?? true,
      permite_retirada_balcao: !!data?.permite_retirada_balcao,
      permite_frete_embutido: !!data?.permite_frete_embutido,
      somente_retirada: !!data?.somente_retirada,
      motoboy_comissao_tipo: data?.motoboy_comissao_tipo ?? 'fixo',
      motoboy_comissao_valor_fixo: parseFloat(data?.motoboy_comissao_valor_fixo ?? 0),
      motoboy_comissao_percentual: parseFloat(data?.motoboy_comissao_percentual ?? 0),
      motoboy_comissao_valor_km: parseFloat(data?.motoboy_comissao_valor_km ?? 0),
      motoboy_comissao_km_fallback: parseFloat(data?.motoboy_comissao_km_fallback ?? 0),
      km_incluso_frete: parseFloat(data?.km_incluso_frete ?? 1),
      valor_km_excedente: parseFloat(data?.valor_km_excedente ?? 0),
      raio_maximo_entrega_km: data?.raio_maximo_entrega_km != null ? parseFloat(data.raio_maximo_entrega_km) : null,
      geocode_falhou: !!data?.geocode_falhou,
      gorjeta_percentual: parseFloat(data?.gorjeta_percentual ?? 0),
      taxa_cartao_percentual: parseFloat(data?.taxa_cartao_percentual ?? 0),
      salao_modo: data?.salao_modo ?? 'ambos',
      recibo_impressora_id: data?.recibo_impressora_id ?? null,
      sangria_acrescimo_impressora_id: data?.sangria_acrescimo_impressora_id ?? null,
      auto_atendimento_habilitado: data?.auto_atendimento_habilitado ?? false,
    };
  }

  async updateConfig(
    restaurantId: number,
    body: {
      pagbank_token?: string;
      pagbank_sandbox?: boolean;
      pagbank_webhook_url?: string;
      pagbank_seller_account_id?: string;
      taxa_pagbank_percent?: number | null;
      chave_pix?: string | null;
      pagamento_manual?: boolean;
      frete_motoboy?: number;
      usa_motoboy?: boolean;
      permite_retirada_balcao?: boolean;
      somente_retirada?: boolean;
      permite_frete_embutido?: boolean;
      motoboy_comissao_tipo?: 'fixo' | 'percentual' | 'km';
      motoboy_comissao_valor_fixo?: number;
      motoboy_comissao_percentual?: number;
      motoboy_comissao_valor_km?: number;
      motoboy_comissao_km_fallback?: number;
      km_incluso_frete?: number;
      valor_km_excedente?: number;
      raio_maximo_entrega_km?: number | null;
      gorjeta_percentual?: number;
      taxa_cartao_percentual?: number;
      salao_modo?: 'mesas' | 'comandas' | 'ambos';
      recibo_impressora_id?: number | null;
      sangria_acrescimo_impressora_id?: number | null;
      auto_atendimento_habilitado?: boolean;
    },
  ) {
    const { data: atual } = await this.supabase.client
      .from('restaurants')
      .select('payment_config, modulo_pagamento_manual')
      .eq('id', restaurantId)
      .maybeSingle();

    const cfg = (atual?.payment_config ?? {}) as Record<string, any>;

    const novo: Record<string, any> = { ...cfg };
    if (body.pagbank_token !== undefined && body.pagbank_token !== '') {
      novo.pagbank_token = body.pagbank_token;
    }
    if (body.pagbank_sandbox !== undefined) novo.pagbank_sandbox = body.pagbank_sandbox;
    if (body.pagbank_webhook_url !== undefined) novo.pagbank_webhook_url = body.pagbank_webhook_url;
    if (body.pagbank_seller_account_id !== undefined) novo.pagbank_seller_account_id = body.pagbank_seller_account_id;
    if (body.taxa_pagbank_percent !== undefined) novo.taxa_pagbank_percent = body.taxa_pagbank_percent;
    if (body.chave_pix !== undefined) novo.chave_pix = body.chave_pix;

    const update: Record<string, any> = { payment_config: novo, updated_at: new Date().toISOString() };
    // Nunca confia só no front pra esconder o toggle — sem o módulo liberado
    // pelo plano/admin, pagamento_manual nunca vira true por aqui mesmo que
    // o body venha manipulado.
    if (body.pagamento_manual !== undefined) {
      update.pagamento_manual = body.pagamento_manual && !!atual?.modulo_pagamento_manual;
    }
    if (body.frete_motoboy !== undefined) update.frete_motoboy = body.frete_motoboy;
    if (body.usa_motoboy !== undefined) update.usa_motoboy = body.usa_motoboy;
    if (body.permite_retirada_balcao !== undefined) update.permite_retirada_balcao = body.permite_retirada_balcao;
    if (body.somente_retirada !== undefined) update.somente_retirada = body.somente_retirada;
    // Sem entrega, só implica sentido com retirada no balcão habilitada — nunca confia
    // só no front pra manter os dois em sincronia.
    if (update.somente_retirada === true) update.permite_retirada_balcao = true;
    if (body.permite_frete_embutido !== undefined) update.permite_frete_embutido = body.permite_frete_embutido;
    if (body.motoboy_comissao_tipo !== undefined) update.motoboy_comissao_tipo = body.motoboy_comissao_tipo;
    if (body.motoboy_comissao_valor_fixo !== undefined) update.motoboy_comissao_valor_fixo = body.motoboy_comissao_valor_fixo;
    if (body.motoboy_comissao_percentual !== undefined) update.motoboy_comissao_percentual = body.motoboy_comissao_percentual;
    if (body.motoboy_comissao_valor_km !== undefined) update.motoboy_comissao_valor_km = body.motoboy_comissao_valor_km;
    if (body.motoboy_comissao_km_fallback !== undefined) update.motoboy_comissao_km_fallback = body.motoboy_comissao_km_fallback;
    if (body.km_incluso_frete !== undefined) update.km_incluso_frete = body.km_incluso_frete;
    if (body.valor_km_excedente !== undefined) update.valor_km_excedente = body.valor_km_excedente;
    if (body.raio_maximo_entrega_km !== undefined) update.raio_maximo_entrega_km = body.raio_maximo_entrega_km;
    if (body.gorjeta_percentual !== undefined) update.gorjeta_percentual = body.gorjeta_percentual;
    if (body.taxa_cartao_percentual !== undefined) update.taxa_cartao_percentual = body.taxa_cartao_percentual;
    if (body.salao_modo !== undefined) update.salao_modo = body.salao_modo;
    if (body.recibo_impressora_id !== undefined) update.recibo_impressora_id = body.recibo_impressora_id;
    if (body.sangria_acrescimo_impressora_id !== undefined) update.sangria_acrescimo_impressora_id = body.sangria_acrescimo_impressora_id;
    if (body.auto_atendimento_habilitado !== undefined) update.auto_atendimento_habilitado = body.auto_atendimento_habilitado;

    const { error } = await this.supabase.client
      .from('restaurants')
      .update(update)
      .eq('id', restaurantId);

    if (error) throw error;
    return this.getConfig(restaurantId);
  }

  async toggleStatus(restaurantId: number, aberto: boolean) {
    if (aberto) {
      const { data: caixaAberto } = await this.supabase.client
        .from('caixas').select('id').eq('restaurant_id', restaurantId).eq('status', 'aberto').maybeSingle();
      if (!caixaAberto) {
        throw new BadRequestException('Abra o caixa antes de abrir o restaurante');
      }
    }
    await this.updateAparencia(restaurantId, { aberto });
    return { aberto };
  }

  async renovarTokenCozinha(restaurantId: number) {
    const novoToken = crypto.randomUUID();
    const { error } = await this.supabase.client
      .from('restaurants')
      .update({ cozinha_token: novoToken })
      .eq('id', restaurantId);
    if (error) throw error;
    return { cozinha_token: novoToken };
  }

  async getCozinha(restaurantId: number) {
    const { data, error } = await this.supabase.client
      .from('orders')
      .select('id, total, status, payment_method, created_at, customer_id, customers(name, phone_e164)')
      .eq('restaurant_id', restaurantId)
      .in('status', ['confirmed', 'preparing'])
      .order('created_at', { ascending: true });
    if (error) throw error;

    const pedidos = await Promise.all(
      (data ?? []).map(async (o: any) => {
        const { data: itensRaw } = await this.supabase.client
          .from('order_items')
          .select('id, quantity, unit_price, product_id, adicionais')
          .eq('order_id', o.id);

        let itens: any[] = itensRaw ?? [];
        if (itens.length > 0) {
          const prodIds = itens.map((i) => i.product_id);
          const { data: prods } = await this.supabase.client
            .from('products').select('id, name').in('id', prodIds);
          const prodMap = Object.fromEntries((prods ?? []).map((p: any) => [p.id, p.name]));
          itens = itens.map((i) => ({ ...i, product_name: prodMap[i.product_id] ?? `Produto #${i.product_id}` }));
        }
        return { ...o, itens };
      }),
    );
    return { pedidos };
  }

  // KDS por setor (módulo Salão): tela genérica reaproveitável por impressora/setor
  // (cozinha, bar, salgados...) — lista PLANA de itens (não agrupa por mesa/comanda,
  // cada item tem sua própria ação de preparo/impressão), ordenada por chegada.
  async getKdsSetor(restaurantId: number, impressoraId: number) {
    // Itens "pronto" de hoje inteiro também entram — sem isso, um clique errado em
    // "Entregue"/"Pronto" faz o item sumir da tela sem chance de desfazer. A tela
    // (Cozinha/Produção) que decide mostrar só os últimos N com opção de expandir.
    const inicioDoDia = new Date();
    inicioDoDia.setHours(0, 0, 0, 0);
    const limiteProntos = inicioDoDia.toISOString();
    const { data: itens, error } = await this.supabase.client
      .from('order_items')
      .select('id, quantity, unit_price, observacao, adicionais, product_id, status, enviado_em, preparando_em, pronto_em, entregue_garcom, garcom_nao_entregou, garcom_indo_buscar, ordem_fila, order_id, products(name), orders(id, restaurant_id, mesa_id, cliente_mesa_nome, garcom_id, customer_id, status, numero_comanda, is_venda_balcao, aberto_por_nome, motoboy_lat, motoboy_lng, delivery_occurrence, total, payment_method, created_at, mesas(numero, nome), garcons(nome))')
      .eq('impressora_id', impressoraId)
      .or(`status.in.(enviado,preparando),and(status.eq.pronto,pronto_em.gte.${limiteProntos})`)
      .order('ordem_fila', { ascending: true, nullsFirst: false })
      .order('enviado_em', { ascending: true });
    if (error) throw error;

    // Item continua 'enviado'/'preparando' mesmo depois do pedido inteiro ser cancelado
    // (cancelarPedidoAdmin cascateia daqui em diante, mas pedido já cancelado antes desse
    // fix fica travado sem essa checagem extra por status do PEDIDO) — some da tela sem
    // precisar corrigir o item no banco manualmente.
    const itensValidos = (itens as any[]).filter((i) => i.orders?.restaurant_id === restaurantId && i.orders?.status !== 'canceled');

    // Um item roteado pra uma impressora/setor pode vir tanto de comanda do salão
    // (mesa_id/garcom_id preenchidos) quanto de pedido de delivery (produto com a
    // mesma impressora configurada) — resolve nome do cliente de delivery à parte
    // pra tela poder filtrar e exibir por canal.
    const customerIds = [...new Set(itensValidos.map((i) => i.orders?.customer_id).filter(Boolean))];
    const { data: customers } = customerIds.length
      ? await this.supabase.client.from('customers').select('id, name').in('id', customerIds)
      : { data: [] as any[] };
    const customerMap = Object.fromEntries((customers ?? []).map((c: any) => [c.id, c.name]));

    // Pedido de delivery pode ter itens em mais de uma praça (ex: bebida no Bar, prato na
    // Cozinha) — quem prepara só uma parte precisa saber o que mais compõe o pedido, pra
    // não soltar cedo demais / saber que precisa combinar o envio junto. Busca em lote quais
    // OUTRAS praças têm item desse mesmo pedido (nunca da própria impressora atual). Só pra
    // delivery — comanda de salão já é vista inteira junto na Comanda (ver ComandaModal).
    const orderIdsDelivery = [...new Set(
      itensValidos.filter((i) => !(i.orders?.mesa_id || i.orders?.garcom_id || i.orders?.cliente_mesa_nome)).map((i) => i.order_id),
    )];
    const outrasPracasPorPedido: Record<number, { setor: string; pronto: boolean; itens: string[] }[]> = {};
    if (orderIdsDelivery.length) {
      const { data: itensOutrasPracas } = await this.supabase.client
        .from('order_items')
        .select('order_id, quantity, status, products(name), impressoras(setor)')
        .in('order_id', orderIdsDelivery)
        .neq('impressora_id', impressoraId)
        .not('impressora_id', 'is', null)
        .neq('status', 'cancelado');
      for (const it of (itensOutrasPracas ?? []) as any[]) {
        const setor = it.impressoras?.setor;
        if (!setor) continue;
        if (!outrasPracasPorPedido[it.order_id]) outrasPracasPorPedido[it.order_id] = [];
        let grupo = outrasPracasPorPedido[it.order_id].find((g) => g.setor === setor);
        if (!grupo) { grupo = { setor, pronto: true, itens: [] }; outrasPracasPorPedido[it.order_id].push(grupo); }
        if (it.status !== 'pronto') grupo.pronto = false;
        grupo.itens.push(`${it.quantity}x ${it.products?.name}`);
      }
    }

    return {
      itens: itensValidos.map((i) => {
        const ehSalao = !!(i.orders?.mesa_id || i.orders?.garcom_id || i.orders?.cliente_mesa_nome);
        const ehAutoAtendimento = i.orders?.aberto_por_nome === 'Auto Atendimento';
        return {
          id: i.id,
          order_id: i.order_id,
          product_name: i.products?.name,
          quantity: i.quantity,
          observacao: i.observacao,
          adicionais: i.adicionais,
          status: i.status,
          enviado_em: i.enviado_em,
          preparando_em: i.preparando_em,
          pronto_em: i.pronto_em,
          entregue_garcom: i.entregue_garcom ?? false,
          garcom_nao_entregou: i.garcom_nao_entregou ?? false,
          garcom_indo_buscar: i.garcom_indo_buscar ?? false,
          tipo: ehSalao ? 'salao' : 'delivery',
          is_auto_atendimento: ehAutoAtendimento,
          mesa: i.orders?.mesas ? `Mesa ${i.orders.mesas.numero}${i.orders.mesas.nome ? ' - ' + i.orders.mesas.nome : ''}` : null,
          mesa_numero: i.orders?.mesas?.numero ?? null,
          numero_comanda: i.orders?.numero_comanda ?? null,
          cliente: i.orders?.cliente_mesa_nome ?? (i.orders?.customer_id ? customerMap[i.orders.customer_id] ?? null : null),
          garcom: i.orders?.garcons?.nome
            ?? (ehAutoAtendimento ? 'Auto Atendimento' : i.orders?.is_venda_balcao ? 'Balcão' : (ehSalao ? 'Sem Garçom - Venda Direta' : null)),
          venda_balcao: i.orders?.is_venda_balcao ?? false,
          // Status de entrega do pedido (delivery) — usado no Bar pra alerta de motoboy
          // (em trânsito/entregue/ocorrência) e botão de localizar no mapa.
          pedido_status: i.orders?.status ?? null,
          motoboy_lat: i.orders?.motoboy_lat ?? null,
          motoboy_lng: i.orders?.motoboy_lng ?? null,
          delivery_occurrence: i.orders?.delivery_occurrence ?? null,
          // Total/forma de pagamento/criação do PEDIDO (não do item) — só relevante pra
          // delivery/balcão, pra card agrupado por pedido mostrar o mesmo resumo da Cozinha.
          pedido_total: i.orders?.total ?? null,
          pedido_payment_method: i.orders?.payment_method ?? null,
          pedido_created_at: i.orders?.created_at ?? null,
          outras_pracas: ehSalao ? [] : (outrasPracasPorPedido[i.order_id] ?? []),
        };
      }),
    };
  }

  // Itens cancelados (item cancelado direto no KDS ou pedido inteiro cancelado, que
  // cascateia pra 'cancelado' em cancelarPedidoAdmin) — aba "Canceladas" de cada ponto de
  // produção, só do dia, pra equipe ver que o pedido saiu da fila por cancelamento e não
  // por bug/sumiço.
  async getKdsSetorCanceladas(restaurantId: number, impressoraId: number) {
    const inicioDoDia = new Date();
    inicioDoDia.setHours(0, 0, 0, 0);
    const { data: itens, error } = await this.supabase.client
      .from('order_items')
      .select('id, quantity, observacao, product_id, status, cancelado_em, order_id, products(name), orders(id, restaurant_id, status, mesa_id, cliente_mesa_nome, garcom_id, customer_id, numero_comanda, is_venda_balcao, aberto_por_nome, mesas(numero, nome), garcons(nome))')
      .eq('impressora_id', impressoraId)
      .eq('status', 'cancelado')
      .gte('cancelado_em', inicioDoDia.toISOString())
      .order('cancelado_em', { ascending: false });
    if (error) throw error;

    const itensValidos = (itens as any[]).filter((i) => i.orders?.restaurant_id === restaurantId);

    const customerIds = [...new Set(itensValidos.map((i) => i.orders?.customer_id).filter(Boolean))];
    const { data: customers } = customerIds.length
      ? await this.supabase.client.from('customers').select('id, name').in('id', customerIds)
      : { data: [] as any[] };
    const customerMap = Object.fromEntries((customers ?? []).map((c: any) => [c.id, c.name]));

    return {
      itens: itensValidos.map((i) => {
        const ehSalao = !!(i.orders?.mesa_id || i.orders?.garcom_id || i.orders?.cliente_mesa_nome);
        return {
          id: i.id,
          order_id: i.order_id,
          product_name: i.products?.name,
          quantity: i.quantity,
          observacao: i.observacao,
          status: i.status,
          cancelado_em: i.cancelado_em,
          tipo: ehSalao ? 'salao' : 'delivery',
          mesa: i.orders?.mesas ? `Mesa ${i.orders.mesas.numero}${i.orders.mesas.nome ? ' - ' + i.orders.mesas.nome : ''}` : null,
          numero_comanda: i.orders?.numero_comanda ?? null,
          cliente: i.orders?.cliente_mesa_nome ?? (i.orders?.customer_id ? customerMap[i.orders.customer_id] ?? null : null),
          garcom: i.orders?.garcons?.nome ?? (i.orders?.is_venda_balcao ? 'Balcão' : (i.orders?.aberto_por_nome ?? null)),
          // Pedido inteiro cancelado (cancelarPedidoAdmin) vs só este item cancelado no KDS.
          pedido_cancelado: i.orders?.status === 'canceled',
        };
      }),
    };
  }

  // Itens "presos" sem setor: produto sem impressora configurada faz o envio pra cozinha
  // marcar o item como 'enviado' mas com impressora_id null — getKdsSetor acima nunca
  // acha esse item (exige impressora_id concreto), então ele fica invisível em toda tela
  // de KDS/Produção. Essa lista existe pra o estabelecimento descobrir e resgatar esses
  // itens (ver reenviarItemParaSetor em salao.service.ts), sem precisar já saber o número
  // da comanda. Sem limite de data — diferente dos "prontos" de getKdsSetor, um item preso
  // aqui não teria como já ter sido resolvido sozinho.
  async getKdsSemImpressora(restaurantId: number) {
    const { data: itens, error } = await this.supabase.client
      .from('order_items')
      .select('id, quantity, observacao, product_id, status, enviado_em, order_id, products(name), orders(id, restaurant_id, mesa_id, cliente_mesa_nome, garcom_id, numero_comanda, is_venda_balcao, aberto_por_nome, mesas(numero, nome), garcons(nome))')
      .is('impressora_id', null)
      .in('status', ['enviado', 'preparando'])
      .order('enviado_em', { ascending: true });
    if (error) throw error;

    const itensValidos = (itens as any[]).filter((i) => i.orders?.restaurant_id === restaurantId);

    return {
      itens: itensValidos.map((i) => ({
        id: i.id,
        order_id: i.order_id,
        product_id: i.product_id,
        product_name: i.products?.name,
        quantity: i.quantity,
        observacao: i.observacao,
        status: i.status,
        enviado_em: i.enviado_em,
        mesa: i.orders?.mesas ? `Mesa ${i.orders.mesas.numero}${i.orders.mesas.nome ? ' - ' + i.orders.mesas.nome : ''}` : null,
        numero_comanda: i.orders?.numero_comanda ?? null,
        cliente: i.orders?.cliente_mesa_nome ?? null,
        garcom: i.orders?.garcons?.nome ?? (i.orders?.is_venda_balcao ? 'Balcão' : (i.orders?.aberto_por_nome ?? null)),
      })),
    };
  }

  // Move só esse item de "aguardando" (enviado) pra "preparando" — ação por item, não
  // por comanda inteira (cada prato tem seu próprio ritmo de preparo).
  async iniciarPreparoItem(itemId: number, restaurantId: number) {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, order_id, orders(restaurant_id, canal, status)')
      .eq('id', itemId)
      .maybeSingle();
    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }

    const { error } = await this.supabase.client
      .from('order_items')
      .update({ status: 'preparando', preparando_em: new Date().toISOString() })
      .eq('id', itemId);
    if (error) throw error;

    // Espelha o que marcarItemPronto já faz do outro lado (todas as praças prontas ->
    // 'ready'): o primeiro item que entra em preparo avança o pedido de 'confirmed' pra
    // 'preparing' — mantém o acompanhamento do cliente ("Em preparo") funcionando mesmo
    // sem nenhuma tela mexer no status do pedido inteiro diretamente. Antes só a Cozinha
    // fazia essa transição manual (botão do pedido inteiro), dessincronizada do status
    // real dos itens nas outras praças (Produção/Bar).
    const pedido = (item as any).orders;
    if (pedido?.canal !== 'presencial' && pedido?.status === 'confirmed') {
      await this.supabase.client.from('orders').update({ status: 'preparing', updated_at: new Date().toISOString() }).eq('id', item.order_id);
    }

    return { ok: true };
  }

  async marcarItemPronto(itemId: number, restaurantId: number) {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, order_id, orders(restaurant_id, canal, status)')
      .eq('id', itemId)
      .maybeSingle();

    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }

    const { error } = await this.supabase.client.from('order_items').update({ status: 'pronto', pronto_em: new Date().toISOString() }).eq('id', itemId);
    if (error) throw error;

    // Pedido de delivery/balcão pode ter itens em praças diferentes (ex: lanche na
    // Cozinha, bebida no Drinks) — cada praça só controla o status dos seus próprios
    // itens. O pedido inteiro só vira 'ready' (libera pro motoboy) quando TODAS as
    // praças envolvidas já marcaram seus itens como prontos, pra não liberar comida
    // que ainda não saiu de outra praça. Comanda de salão não usa esse status
    // ('aberta'/'paga', não 'ready'), então só entra aqui fora do canal presencial.
    const pedido = (item as any).orders;
    if (pedido?.canal !== 'presencial' && ['confirmed', 'preparing'].includes(pedido?.status)) {
      const { data: itensRestantes } = await this.supabase.client
        .from('order_items')
        .select('id, status')
        .eq('order_id', item.order_id)
        .neq('status', 'cancelado');
      const todosProntos = (itensRestantes ?? []).length > 0 && (itensRestantes ?? []).every((i: any) => i.status === 'pronto');
      if (todosProntos) {
        await this.supabase.client.from('orders').update({ status: 'ready', updated_at: new Date().toISOString() }).eq('id', item.order_id);
        await this.telegram.avisarPedidoPronto(item.order_id);
        await this.whatsapp.avisarPedidoPronto(item.order_id);
      }
    }

    return { ok: true };
  }

  // Produção/Bar confirmando a entrega em nome do garçom — mesma mutação que
  // SalaoService.confirmarEntregaItem (tela do garçom), só que sem exigir a comanda ser
  // desse garçom específico: aqui quem confirma é o estabelecimento, com controle total.
  // Força status pra 'pronto' se ainda estava 'preparando' (fluxo do Bar pode pular
  // direto de 'enviado' pra 'pronto' via marcarItemPronto, mas cobre o caso geral).
  async confirmarEntregaGarcom(itemId: number, restaurantId: number) {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status, pronto_em, orders(restaurant_id)')
      .eq('id', itemId)
      .maybeSingle();

    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }
    if (item.status !== 'preparando' && item.status !== 'pronto') {
      throw new ForbiddenException('Item ainda não está em preparo');
    }

    const agora = new Date().toISOString();
    const update: Record<string, unknown> = {
      entregue_garcom: true, entregue_em: agora, garcom_nao_entregou: false,
    };
    if (item.status === 'preparando') {
      update.status = 'pronto';
      update.pronto_em = item.pronto_em ?? agora;
    }

    const { error } = await this.supabase.client.from('order_items').update(update).eq('id', itemId);
    if (error) throw error;

    return { ok: true };
  }

  // Desfaz clique errado na Cozinha/Bar — volta um passo (pronto -> preparando ->
  // enviado/aguardando). "Enviado" já é o início da fila do KDS, não dá pra voltar mais.
  async voltarStatusItem(itemId: number, restaurantId: number) {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status, order_id, orders(restaurant_id)')
      .eq('id', itemId)
      .maybeSingle();

    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }

    if (item.status === 'pronto') {
      const { error } = await this.supabase.client
        .from('order_items')
        .update({ status: 'preparando', pronto_em: null })
        .eq('id', itemId);
      if (error) throw error;
      return { ok: true, status: 'preparando' };
    }

    if (item.status === 'preparando') {
      const { error } = await this.supabase.client
        .from('order_items')
        .update({ status: 'enviado', preparando_em: null })
        .eq('id', itemId);
      if (error) throw error;
      return { ok: true, status: 'enviado' };
    }

    throw new BadRequestException('Item já está aguardando — não dá pra voltar mais');
  }

  // Cancela item ainda "Aguardando Preparo" — some da fila de Produção e Cozinha
  // (ambas leem por status via GET /kds). Só permite nesse estágio: depois que a
  // cozinha já começou o preparo, cancelar teria que envolver estorno/decisão do
  // dono, fora do escopo desse botão rápido.
  async cancelarItem(itemId: number, restaurantId: number) {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status, order_id, product_id, quantity, orders(restaurant_id)')
      .eq('id', itemId)
      .maybeSingle();

    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }

    if (item.status !== 'enviado') {
      throw new BadRequestException('Só é possível cancelar um item enquanto está Aguardando Preparo');
    }

    const { error } = await this.supabase.client
      .from('order_items')
      .update({ status: 'cancelado', cancelado_em: new Date().toISOString() })
      .eq('id', itemId);
    if (error) throw error;

    await this.estoque.restaurarItens([{ product_id: item.product_id, quantity: item.quantity }]);

    return { ok: true };
  }

  // Adiantar/atrasar item na fila "Aguardando Preparo" — troca de posição com o vizinho
  // (cima/baixo). Resequencia ordem_fila de TODOS os itens "enviado" do setor pra manter
  // consistência: sem isso, itens ainda sem ordem_fila (null) ficariam intercalados de
  // forma imprevisível com os já reordenados.
  async moverPosicaoItem(itemId: number, restaurantId: number, direcao: 'cima' | 'baixo') {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status, impressora_id, order_id, orders(restaurant_id)')
      .eq('id', itemId)
      .maybeSingle();

    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }
    if (item.status !== 'enviado') {
      throw new BadRequestException('Só é possível reordenar um item enquanto está Aguardando Preparo');
    }

    const { data: fila, error } = await this.supabase.client
      .from('order_items')
      .select('id, ordem_fila, enviado_em')
      .eq('impressora_id', item.impressora_id)
      .eq('status', 'enviado')
      .order('ordem_fila', { ascending: true, nullsFirst: false })
      .order('enviado_em', { ascending: true });
    if (error) throw error;

    const lista = fila as any[];
    const idx = lista.findIndex((i) => i.id === itemId);
    const swapIdx = direcao === 'cima' ? idx - 1 : idx + 1;
    if (idx === -1 || swapIdx < 0 || swapIdx >= lista.length) {
      throw new BadRequestException('Item já está na ponta da fila');
    }

    [lista[idx], lista[swapIdx]] = [lista[swapIdx], lista[idx]];

    await Promise.all(
      lista.map((i, novaPos) =>
        this.supabase.client.from('order_items').update({ ordem_fila: novaPos }).eq('id', i.id),
      ),
    );

    return { ok: true };
  }

  private readonly STATUS_ABERTOS = ['pending', 'confirmed', 'preparing', 'ready', 'motoboy_collecting', 'out_for_delivery'];
  private readonly COMANDA_STATUS_ABERTOS = ['aberta', 'fechada_garcom'];

  // Venda finalizada = entregue (delivery) ou paga (comanda do salão) — sem isso o
  // resumo/KPI do dashboard ignorava toda venda do salão (comanda nunca vira 'delivered').
  private readonly STATUS_VENDA_FINALIZADA = ['delivered', 'paga'];

  // Comanda do salão pode ter N pagamentos com formas diferentes (parcial pelo garçom +
  // resto pelo caixa) — orders.payment_method só guarda a última forma usada no
  // fechamento, então pra decompor certo o "por forma de pagamento" precisa ir direto
  // no ledger de comanda_pagamentos. Delivery continua com pagamento único (sem mudança).
  private async buscarPagamentosPorComanda(pedidos: any[]): Promise<Map<number, { order_id: number; valor: number; valor_recebido: number | null; forma_pagamento: string; origem: string; troco: number; criado_em: string; taxa_cartao_valor: number; troco_e_gorjeta: boolean; taxa_cartao_prejuizo: number }[]>> {
    const idsComanda = pedidos.filter((p: any) => p.canal === 'presencial').map((p: any) => p.id);
    const mapa = new Map<number, { order_id: number; valor: number; valor_recebido: number | null; forma_pagamento: string; origem: string; troco: number; criado_em: string; taxa_cartao_valor: number; troco_e_gorjeta: boolean; taxa_cartao_prejuizo: number }[]>();
    if (!idsComanda.length) return mapa;

    const { data } = await this.supabase.client
      .from('comanda_pagamentos')
      .select('order_id, valor, valor_recebido, forma_pagamento, origem, troco, criado_em, taxa_cartao_valor, troco_e_gorjeta, taxa_cartao_prejuizo')
      .in('order_id', idsComanda);

    for (const p of (data ?? []) as any[]) {
      if (!mapa.has(p.order_id)) mapa.set(p.order_id, []);
      mapa.get(p.order_id)!.push({ order_id: p.order_id, valor: p.valor, valor_recebido: p.valor_recebido ?? null, forma_pagamento: p.forma_pagamento, origem: p.origem, troco: p.troco ?? 0, criado_em: p.criado_em, taxa_cartao_valor: p.taxa_cartao_valor ?? 0, troco_e_gorjeta: !!p.troco_e_gorjeta, taxa_cartao_prejuizo: p.taxa_cartao_prejuizo ?? 0 });
    }
    return mapa;
  }

  // Soma o valor (quantidade × preço) dos itens marcados cortesia por comanda — não entra
  // em total_vendas/caixa (ver recalcularTotalSemCortesia em salao-pdv.service.ts), mas o
  // fechamento precisa mostrar quanto foi dado de brinde, não só escondê-lo do faturamento.
  private async buscarCortesiasPorComanda(
    pedidos: any[],
  ): Promise<Map<number, { total: number; itens: { nome: string; quantity: number; unit_price: number }[] }>> {
    const idsComanda = pedidos.filter((p: any) => p.canal === 'presencial').map((p: any) => p.id);
    const mapa = new Map<number, { total: number; itens: { nome: string; quantity: number; unit_price: number }[] }>();
    if (!idsComanda.length) return mapa;

    const { data } = await this.supabase.client
      .from('order_items')
      .select('order_id, quantity, unit_price, combo_nome, products(name)')
      .in('order_id', idsComanda)
      .eq('cortesia', true);

    for (const i of (data ?? []) as any[]) {
      const atual = mapa.get(i.order_id) ?? { total: 0, itens: [] };
      atual.total += i.quantity * i.unit_price;
      atual.itens.push({ nome: i.combo_nome ?? i.products?.name ?? 'Item', quantity: i.quantity, unit_price: i.unit_price });
      mapa.set(i.order_id, atual);
    }
    return mapa;
  }

  private calcularResumo(
    pedidos: any[],
    saidas: any[],
    valor_inicial: number,
    entradas: any[] = [],
    pagamentosPorComanda?: Map<number, { valor: number; valor_recebido?: number | null; forma_pagamento: string; taxa_cartao_valor?: number; taxa_cartao_prejuizo?: number; criado_em?: string }[]>,
    cortesiasPorComanda?: Map<number, { total: number; itens: { nome: string; quantity: number; unit_price: number }[] }>,
  ) {
    const entregues = pedidos.filter((p) => this.STATUS_VENDA_FINALIZADA.includes(p.status));
    const total_saidas = saidas.reduce((s: number, e: any) => s + (e.valor ?? 0), 0);
    const total_entradas = entradas.reduce((s: number, e: any) => s + (e.valor ?? 0), 0);

    // orders.total (comanda do salão) guarda só subtotal-desconto+acréscimo — a taxa de
    // cartão cobrada do cliente fica em comanda_pagamentos.taxa_cartao_valor. Entra num
    // bucket "taxa_cartao" à parte (não somado dentro de Cartão Crédito/Débito) pra
    // aparecer explícito na conferência de fechamento, sem esconder dentro da forma.
    let total_vendas = 0;
    const por_pagamento: Record<string, number> = {};
    // Taxa por forma (não some no bucket único "taxa_cartao") — pra tela de fechamento
    // poder mostrar "Débito R$161,70 + taxa R$11,32 = R$173,02" em vez de um total
    // de taxa solto, sem saber se veio do débito ou do crédito.
    const taxa_por_forma: Record<string, number> = {};
    // Dinheiro que o cliente entregou de fato (valor_recebido) — só pra exibição na
    // conferência de fechamento. O que entra/sai fisicamente do caixa já é lançado como
    // entrada/saída no ledger (ver registrarEntradaCaixa/registrarSaidaCaixa em
    // salao.service.ts), então especie_calculada usa entradas_especie/saidas_especie,
    // não esse valor — contar os dois juntos duplicaria a entrada em espécie.
    let cash_recebido = 0;
    let total_cortesias = 0;
    const cortesias_itens: { order_id: number; numero_comanda: number | null; mesa: string | null; cliente_nome: string | null; nome: string; quantity: number; unit_price: number; valor: number; criado_em: string | null }[] = [];
    // Detalhe das vendas que compõem cada bucket de por_pagamento — pro "mostrar
    // detalhado" do card Vendas por método de pagamento. orders.payment_method não é
    // confiável pra comanda com pagamento dividido (só guarda resumo do último lançado,
    // ver salao-pdv.service.ts), então usa pagamentosPorComanda (forma_pagamento real por
    // lançamento) pra esses casos, igual ao resto desse loop.
    const vendas_detalhe: Record<string, { order_id: number; numero_comanda: number | null; mesa: string | null; cliente_nome: string | null; valor: number; criado_em: string | null }[]> = {};
    for (const p of entregues) {
      if (p.canal === 'presencial') {
        const cortesiaComanda = cortesiasPorComanda?.get(p.id);
        total_cortesias += cortesiaComanda?.total ?? 0;
        for (const item of cortesiaComanda?.itens ?? []) {
          cortesias_itens.push({
            order_id: p.id,
            numero_comanda: p.numero_comanda ?? null,
            mesa: p.mesas?.nome ?? (p.mesas?.numero != null ? `Mesa ${p.mesas.numero}` : null),
            cliente_nome: p.cliente_mesa_nome ?? null,
            nome: item.nome,
            quantity: item.quantity,
            unit_price: item.unit_price,
            valor: parseFloat((item.quantity * item.unit_price).toFixed(2)),
            criado_em: p.created_at ?? null,
          });
        }
      }
      const pagamentosComanda = p.canal === 'presencial' ? pagamentosPorComanda?.get(p.id) : undefined;
      if (pagamentosComanda?.length) {
        for (const pag of pagamentosComanda) {
          const m = pag.forma_pagamento ?? 'outro';
          const taxa = pag.taxa_cartao_valor ?? 0;
          por_pagamento[m] = (por_pagamento[m] ?? 0) + (pag.valor ?? 0);
          const detalheBase = {
            order_id: p.id,
            numero_comanda: p.numero_comanda ?? null,
            mesa: p.mesas?.nome ?? (p.mesas?.numero != null ? `Mesa ${p.mesas.numero}` : null),
            cliente_nome: p.cliente_mesa_nome ?? null,
            criado_em: pag.criado_em ?? p.created_at ?? null,
          };
          if (taxa > 0) {
            por_pagamento['taxa_cartao'] = (por_pagamento['taxa_cartao'] ?? 0) + taxa;
            taxa_por_forma[m] = (taxa_por_forma[m] ?? 0) + taxa;
            (vendas_detalhe['taxa_cartao'] ??= []).push({ ...detalheBase, valor: taxa });
          }
          total_vendas += (pag.valor ?? 0) + taxa;
          if (m === 'cash') cash_recebido += pag.valor_recebido ?? pag.valor ?? 0;
          (vendas_detalhe[m] ??= []).push({ ...detalheBase, valor: pag.valor ?? 0 });
        }
      } else {
        const m = p.payment_method ?? 'outro';
        const taxa = p.entrega_pagamento?.taxa_cartao_valor ?? 0;
        por_pagamento[m] = (por_pagamento[m] ?? 0) + (p.total ?? 0);
        const detalheBase = {
          order_id: p.id,
          numero_comanda: null,
          mesa: null,
          cliente_nome: p.customers?.name ?? null,
          criado_em: p.created_at ?? null,
        };
        if (taxa > 0) {
          por_pagamento['taxa_cartao'] = (por_pagamento['taxa_cartao'] ?? 0) + taxa;
          taxa_por_forma[m] = (taxa_por_forma[m] ?? 0) + taxa;
          (vendas_detalhe['taxa_cartao'] ??= []).push({ ...detalheBase, valor: taxa });
        }
        total_vendas += (p.total ?? 0) + taxa;
        if (m === 'cash') cash_recebido += p.total ?? 0;
        (vendas_detalhe[m] ??= []).push({ ...detalheBase, valor: p.total ?? 0 });
      }
    }

    const saidas_especie = saidas
      .filter((s: any) => !s.meio || s.meio === 'dinheiro')
      .reduce((s: number, e: any) => s + (e.valor ?? 0), 0);
    const entradas_especie = entradas
      .filter((e: any) => !e.meio || e.meio === 'dinheiro')
      .reduce((s: number, e: any) => s + (e.valor ?? 0), 0);
    const especie_calculada = valor_inicial + entradas_especie - saidas_especie;

    // Movimentos em Pix fora da venda em si — hoje só o troco devolvido via Pix (tipo
    // 'troco_pix', ver registrarSaidaCaixa em salao.service.ts), que sai do Pix do
    // estabelecimento sem passar pela espécie física. Não tem "fundo inicial" em Pix —
    // pix_calculado é só o líquido desse ajuste automático (normalmente negativo). Filtra
    // por tipo, não só meio — sangria/adição MANUAL em Pix não é venda, entra só em
    // ajuste_por_meio (senão contaria a sangria duas vezes aqui e lá).
    const saidas_pix = saidas
      .filter((s: any) => s.meio === 'pix' && s.tipo === 'troco_pix')
      .reduce((s: number, e: any) => s + (e.valor ?? 0), 0);
    const entradas_pix = entradas
      .filter((e: any) => e.meio === 'pix' && e.tipo === 'troco_pix')
      .reduce((s: number, e: any) => s + (e.valor ?? 0), 0);
    const pix_calculado = entradas_pix - saidas_pix;

    // saldo (contábil) já conta a venda em dinheiro via total_vendas — as entradas/saídas
    // automáticas de venda_dinheiro/troco (ver registrarEntradaCaixa/registrarSaidaCaixa em
    // salao.service.ts) representam a MESMA venda no ledger físico do caixa. Somar
    // total_entradas/total_saidas crus aqui contaria essa venda duas vezes. Filtra fora só
    // pra esse cálculo — total_entradas/total_saidas retornados continuam com tudo, pro
    // ledger (KPIs "Adições"/"Sangrias") mostrar os lançamentos automáticos normalmente.
    // estorno_troco compensa o troco original (já fora de saidas_saldo) quando um
    // pagamento com troco é corrigido/removido — mesma lógica do estorno_pagamento.
    const entradas_saldo = entradas
      .filter((e: any) => e.tipo !== 'venda_dinheiro' && e.tipo !== 'estorno_troco')
      .reduce((s: number, e: any) => s + (e.valor ?? 0), 0);
    // estorno_pagamento compensa uma venda_dinheiro que também já ficou de fora daqui
    // (pagamento corrigido/removido) — mesma lógica do troco, senão penaliza o saldo
    // líquido por uma venda que nem conta mais em total_vendas.
    const saidas_saldo = saidas
      .filter((s: any) => s.tipo !== 'troco' && s.tipo !== 'estorno_pagamento')
      .reduce((s: number, e: any) => s + (e.valor ?? 0), 0);

    // Ajuste líquido de sangria/adição manual por meio, pro card "Vendas por método de
    // pagamento" mostrar saldo líquido ao lado do bruto (sangria de dinheiro deve reduzir
    // o Dinheiro exibido, sangria de cartão reduzir Crédito/Débito, etc). Exclui os tipos
    // automáticos que já representam a PRÓPRIA venda (venda_dinheiro/troco/troco_pix/
    // estorno_*, ver comentários acima) — senão a venda seria descontada duas vezes.
    const TIPOS_AUTO_SAIDA = new Set(['troco', 'troco_pix', 'estorno_pagamento']);
    const TIPOS_AUTO_ENTRADA = new Set(['venda_dinheiro', 'estorno_troco']);
    const ajusteLiquidoPorMeio = (meio: string) => {
      const ent = entradas
        .filter((e: any) => (e.meio ?? 'dinheiro') === meio && !TIPOS_AUTO_ENTRADA.has(e.tipo))
        .reduce((s: number, e: any) => s + (e.valor ?? 0), 0);
      const sai = saidas
        .filter((s: any) => (s.meio ?? 'dinheiro') === meio && !TIPOS_AUTO_SAIDA.has(s.tipo))
        .reduce((s: number, e: any) => s + (e.valor ?? 0), 0);
      return ent - sai;
    };
    const ajuste_por_meio = {
      dinheiro: ajusteLiquidoPorMeio('dinheiro'),
      pix: ajusteLiquidoPorMeio('pix'),
      credito: ajusteLiquidoPorMeio('credito'),
      debito: ajusteLiquidoPorMeio('debito'),
    };

    return {
      total_pedidos: pedidos.length,
      entregues: entregues.length,
      em_andamento: pedidos.filter((p: any) => this.STATUS_ABERTOS.includes(p.status) || this.COMANDA_STATUS_ABERTOS.includes(p.status)).length,
      cancelados: pedidos.filter((p: any) => p.status === 'canceled').length,
      total_vendas,
      total_saidas,
      total_entradas,
      saldo: valor_inicial + total_vendas + entradas_saldo - saidas_saldo,
      por_pagamento,
      taxa_por_forma,
      vendas_detalhe,
      ajuste_por_meio,
      especie_calculada,
      saidas_especie,
      entradas_especie,
      pix_calculado,
      saidas_pix,
      entradas_pix,
      cash_recebido,
      total_cortesias: parseFloat(total_cortesias.toFixed(2)),
      cortesias_itens,
    };
  }

  // Venda/Plataforma/Líquido por pedido delivery, só a partir do PAGAMENTO
  // CONFIRMADO (não precisa esperar "entregue" -- diferente do trigger
  // on_order_delivered que alimenta plataforma_comissoes/fatura, que
  // continua esperando entrega de propósito, ver buscarComissoesNaoColetadas
  // em planos.service.ts). Reflete dinheiro que JÁ se moveu: se o split do
  // PagBank estava ativo, a plataforma já recebeu a comissão na hora --
  // senão, tudo ficou com a loja por ora e a comissão só vira cobrança
  // depois, na fatura do plano (mesmo critério de split_ativo usado lá).
  private async calcularFinanceiroPlataformaDelivery(restaurantId: number, pedidosDelivery: any[]) {
    const mapa = new Map<number, { pagamento_confirmado: boolean; comissao_valor: number; valor_liquido: number }>();
    if (!pedidosDelivery.length) return mapa;

    const [{ data: pagamentosRows }, { data: restData }, { data: platData }] = await Promise.all([
      this.supabase.client
        .from('pagamentos')
        .select('order_id, status, split_ativo')
        .in('order_id', pedidosDelivery.map((p: any) => p.id)),
      this.supabase.client.from('restaurants').select('comissao_pct').eq('id', restaurantId).maybeSingle(),
      this.supabase.client.from('platform_settings').select('config').eq('id', 1).maybeSingle(),
    ]);

    const comissaoPct: number = restData?.comissao_pct ?? parseFloat(platData?.config?.comissao_padrao_pct ?? '5') ?? 5;
    const pagamentoPorPedido = new Map((pagamentosRows ?? []).map((p: any) => [p.order_id, p]));

    for (const o of pedidosDelivery as any[]) {
      const pagamento = pagamentoPorPedido.get(o.id);
      const pagamentoConfirmado = pagamento?.status === 'paid';
      if (!pagamentoConfirmado) {
        mapa.set(o.id, { pagamento_confirmado: false, comissao_valor: 0, valor_liquido: 0 });
        continue;
      }
      if (!pagamento.split_ativo) {
        // Split não rodou nessa venda -- dinheiro 100% com a loja por ora,
        // comissão vira cobrança na fatura do plano depois (não agora).
        mapa.set(o.id, { pagamento_confirmado: true, comissao_valor: 0, valor_liquido: parseFloat(o.total) });
        continue;
      }
      const freteBase = parseFloat(o.frete_cobrado ?? 0) + parseFloat(o.frete_excedente_cobrado ?? 0);
      const baseComissao = Math.max(0, parseFloat(o.total) - freteBase);
      const comissaoValor = Math.round(baseComissao * comissaoPct) / 100;
      mapa.set(o.id, { pagamento_confirmado: true, comissao_valor: comissaoValor, valor_liquido: parseFloat((parseFloat(o.total) - comissaoValor).toFixed(2)) });
    }
    return mapa;
  }

  async getCaixa(restaurantId: number) {
    const { data: restaurantData } = await this.supabase.client
      .from('restaurants')
      .select('aparencia, saldo_caixa')
      .eq('id', restaurantId)
      .maybeSingle();
    const status_restaurante: boolean = (restaurantData?.aparencia?.aberto) === true;
    const saldo_caixa: number = restaurantData?.saldo_caixa ?? 0;

    // Saldo de caixas fechados que não passaram pelo fluxo de destinação
    // (criados antes da feature — o dinheiro físico ainda existe e deve ser contabilizado)
    const { data: caixasSemDestinacao } = await this.supabase.client
      .from('caixas')
      .select('resumo, destinacao_fechamento')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'fechado')
      .is('destinacao_fechamento', null);

    const saldo_fechados_pendente: number = (caixasSemDestinacao ?? []).reduce((sum: number, c: any) => {
      return sum + (c.resumo?.saldo ?? 0);
    }, 0);

    const { data: caixa } = await this.supabase.client
      .from('caixas')
      .select('*')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'aberto')
      .maybeSingle();

    if (!caixa) {
      const { data: expirado } = await this.supabase.client
        .from('caixas').select('*').eq('restaurant_id', restaurantId).eq('status', 'expirado').maybeSingle();
      return { status_restaurante, aberto: false, expirado: !!expirado, caixa_expirado: expirado ?? null, pedidos: [], resumo: null, saldo_caixa, saldo_fechados_pendente };
    }

    const { data: ordersData } = await this.supabase.client
      .from('orders')
      .select('id, total, frete_cobrado, frete_excedente_cobrado, troco_para, status, payment_method, canal, retirada_balcao, created_at, updated_at, customer_id, motoboy_id, caixa_id, mesa_id, cliente_mesa_nome, numero_comanda, entrega_pagamento, customers(name, phone_e164), motoboys(name), mesas(numero, nome)')
      .eq('restaurant_id', restaurantId)
      .or(`caixa_id.eq.${caixa.id},and(caixa_id.is.null,created_at.gte.${caixa.aberto_em})`)
      .order('created_at', { ascending: false });

    const pedidosBrutos = ordersData ?? [];
    const saidas = (caixa.saidas ?? []) as any[];
    const entradas = (caixa.entradas ?? []) as any[];
    const pagamentosPorComanda = await this.buscarPagamentosPorComanda(pedidosBrutos);
    const cortesiasPorComanda = await this.buscarCortesiasPorComanda(pedidosBrutos);
    const resumo = this.calcularResumo(pedidosBrutos, saidas, caixa.valor_inicial, entradas, pagamentosPorComanda, cortesiasPorComanda);

    // Dá autonomia pro painel Delivery ver, sem abrir cada pedido, quais praças (Cozinha/
    // Bar/Drinks...) já terminaram e quais faltam antes de liberar pro motoboy.
    const pedidosDelivery = pedidosBrutos.filter((p: any) => p.canal !== 'presencial');
    const idsDelivery = pedidosDelivery.map((p: any) => p.id);
    const pracas = await this.pracasPorPedido(idsDelivery);
    const financeiroPorPedido = await this.calcularFinanceiroPlataformaDelivery(restaurantId, pedidosDelivery);
    const pedidos = pedidosBrutos.map((p: any) => (
      p.canal !== 'presencial'
        ? { ...p, pracas: pracas[p.id] ?? [], financeiro_plataforma: financeiroPorPedido.get(p.id) ?? null }
        : p
    ));

    return {
      status_restaurante,
      aberto: true,
      expirado: false,
      id: caixa.id,
      nome_operador: caixa.nome_operador,
      aberto_em: caixa.aberto_em,
      valor_inicial: caixa.valor_inicial,
      saidas,
      entradas,
      pedidos,
      resumo,
      saldo_caixa,
      saldo_fechados_pendente,
    };
  }

  async abrirCaixa(restaurantId: number, body: { nome_operador: string; valor_inicial?: number }) {
    if (!body.nome_operador?.trim()) throw new BadRequestException('Nome do operador é obrigatório');

    const { data: existente } = await this.supabase.client
      .from('caixas').select('id, status').eq('restaurant_id', restaurantId)
      .in('status', ['aberto', 'expirado']).maybeSingle();

    if (existente?.status === 'aberto') throw new ConflictException('Já existe um caixa aberto');
    if (existente?.status === 'expirado') throw new ConflictException('Existe um caixa expirado. Feche-o antes de abrir outro');

    // Usar saldo_caixa como valor_inicial padrão se não informado
    const { data: restaurant } = await this.supabase.client
      .from('restaurants').select('saldo_caixa').eq('id', restaurantId).maybeSingle();
    const saldoCaixaAtual = restaurant?.saldo_caixa ?? 0;
    const valorInicial = body.valor_inicial !== undefined ? body.valor_inicial : saldoCaixaAtual;

    const { data: novo, error } = await this.supabase.client
      .from('caixas')
      .insert({ restaurant_id: restaurantId, nome_operador: body.nome_operador.trim(), valor_inicial: valorInicial })
      .select('*')
      .single();

    if (error) throw error;

    // Zerar saldo_caixa — o valor agora está dentro do caixa aberto
    await this.supabase.client.from('restaurants')
      .update({ saldo_caixa: 0 }).eq('id', restaurantId);

    return this.getCaixa(restaurantId);
  }

  // Levantamento completo do que trava (ou só chama atenção) no fechamento do caixa —
  // pedidos delivery/retirada em aberto, comandas/mesas do salão, itens ainda em
  // produção e garçons que esqueceram de encerrar o turno. Reaproveitado tanto pelo
  // preview (GET, mostrado assim que o dono clica em "Fechar Caixa", antes de tentar
  // de fato) quanto pelo 409 do fecharCaixa (proteção contra corrida — algo abriu
  // entre o preview e a confirmação).
  async situacaoFechamento(restaurantId: number) {
    // Escopado por restaurant_id (não caixa_id) — uma comanda/pedido deixado pendente
    // num fechamento anterior ("fiado, cobrado no próximo caixa aberto") continua com
    // caixa_id apontando pro caixa antigo já fechado; filtrar por caixa_id do caixa
    // atual fazia essas pendências carregadas ficarem invisíveis pra sempre nos
    // fechamentos seguintes.
    const { data: pedidosAbertosRaw } = await this.supabase.client
      .from('orders').select('id, status, total, retirada_balcao, created_at')
      .eq('restaurant_id', restaurantId)
      .in('status', this.STATUS_ABERTOS);

    // Retirada no balcão é tecnicamente um pedido "delivery" (canal != presencial),
    // mas pro dono decidir o fechamento é uma pendência bem diferente de "ainda a
    // caminho com motoboy" — separa em lista própria. Mantém TODOS os status abertos
    // (não só 'ready') pra não sumir com pendência real da contagem/listagem — o
    // front destaca visualmente os que já estão prontos (aguardando o cliente ser
    // chamado) dos que ainda estão em preparo.
    const pedidosDelivery = (pedidosAbertosRaw ?? []).filter((p: any) => !p.retirada_balcao);
    const pedidosBalcao = (pedidosAbertosRaw ?? []).filter((p: any) => p.retirada_balcao);

    const { data: comandasAbertas } = await this.supabase.client
      .from('orders')
      .select('id, status, mesa_id, mesas(numero, nome)')
      .eq('restaurant_id', restaurantId)
      .eq('canal', 'presencial')
      .in('status', this.COMANDA_STATUS_ABERTOS);

    const { data: mesasAbertas } = await this.supabase.client
      .from('mesas')
      .select('id, numero, nome, status')
      .eq('restaurant_id', restaurantId)
      .neq('status', 'livre');

    // Itens de comanda/venda balcão ainda não prontos, sem restringir pelo status da comanda
    // (aberta/fechada_garcom) — uma venda balcão já paga (status 'paga') continua com o item
    // 'enviado'/'preparando' até a cozinha terminar, e essa pendência real (comida não pronta,
    // cliente esperando no balcão) não deve depender de a comanda ainda estar em aberto. Mesmo
    // filtro (canal presencial, sem restrição de orders.status) que a tela da Cozinha já usa.
    const { data: itensEmPreparo } = await this.supabase.client
      .from('order_items')
      .select('id, order_id, quantity, status, products(name), orders!inner(restaurant_id, canal, numero_comanda, mesa_id, cliente_mesa_nome, is_venda_balcao, mesas(numero, nome))')
      .eq('orders.restaurant_id', restaurantId)
      .eq('orders.canal', 'presencial')
      .in('status', ['enviado', 'preparando']);

    // Recorte de "ainda em produção" dentro dos pedidos delivery/retirada — parados
    // em 'confirmed' (Aguardando Preparo) ou 'preparing' (Em Preparo). É só informativo
    // pro operador decidir o que avançar antes de fechar; itens_em_preparo (acima) já é,
    // por si só, motivo de bloqueio (ver temPendencias).
    const pedidosEmPreparo = (pedidosAbertosRaw ?? []).filter((p: any) => p.status === 'confirmed' || p.status === 'preparing');

    // Turno de garçom aberto não bloqueia o fechamento (não é pendência financeira),
    // mas o dono precisa saber quem "ainda está trabalhando" pra encerrar o turno na
    // hora, em vez de descobrir isso só no relatório do dia seguinte.
    const garconsTurnoAberto = await this.garcomTurnoService.listarTurnosAbertos(restaurantId);

    const temPendencias = pedidosDelivery.length > 0 || pedidosBalcao.length > 0
      || (comandasAbertas ?? []).length > 0 || (mesasAbertas ?? []).length > 0 || (itensEmPreparo ?? []).length > 0;

    // Shape em snake_case — igual ao payload do 409 de fecharCaixa (ver abaixo) — pro
    // front consumir os dois de um jeito só, seja no preview (GET) ou na corrida do POST.
    return {
      tem_pendencias: temPendencias,
      pedidos: pedidosDelivery,
      pedidos_balcao: pedidosBalcao,
      comandas: comandasAbertas ?? [],
      mesas: mesasAbertas ?? [],
      itens_em_preparo: itensEmPreparo ?? [],
      pedidos_em_preparo: pedidosEmPreparo,
      garcons_turno_aberto: garconsTurnoAberto,
    };
  }

  async fecharCaixa(restaurantId: number, body?: { dinheiro_contado?: number; permitir_pendencias?: boolean }) {
    const { data: caixa } = await this.supabase.client
      .from('caixas').select('*').eq('restaurant_id', restaurantId)
      .in('status', ['aberto', 'expirado']).maybeSingle();

    if (!caixa) throw new NotFoundException('Nenhum caixa aberto');

    const situacao = await this.situacaoFechamento(restaurantId);
    const { tem_pendencias: temPendencias, comandas: comandasAbertas, mesas: mesasAbertas, itens_em_preparo: itensEmPreparo } = situacao;

    if (temPendencias && !body?.permitir_pendencias) {
      throw new ConflictException({
        message: 'Existem pendências em aberto: feche os pedidos, comandas e mesas antes de fechar o caixa',
        pedidos_abertos: situacao.pedidos.length,
        comandas_abertas: comandasAbertas.length,
        mesas_abertas: mesasAbertas.length,
        ...situacao,
      });
    }

    // Mesa não pode ficar travada esperando o caixa reabrir — libera pro próximo
    // cliente e a pendência (se houver comanda em aberto) segue como fiado,
    // cobrada no caixa aberto quando o pagamento acontecer.
    if (mesasAbertas.length > 0) {
      await this.supabase.client
        .from('mesas')
        .update({ status: 'livre' })
        .in('id', mesasAbertas.map((m) => m.id));
    }

    const { data: todosPedidos } = await this.supabase.client
      .from('orders').select('id, total, status, payment_method, canal, created_at, entrega_pagamento, numero_comanda, cliente_mesa_nome, mesas(numero, nome)')
      .or(`caixa_id.eq.${caixa.id},and(caixa_id.is.null,created_at.gte.${caixa.aberto_em})`);

    const saidas = (caixa.saidas ?? []) as any[];
    const entradas = (caixa.entradas ?? []) as any[];
    const pagamentosPorComanda = await this.buscarPagamentosPorComanda(todosPedidos ?? []);
    const cortesiasPorComanda = await this.buscarCortesiasPorComanda(todosPedidos ?? []);
    const resumo = this.calcularResumo(todosPedidos ?? [], saidas, caixa.valor_inicial, entradas, pagamentosPorComanda, cortesiasPorComanda);
    const fechado_em = new Date().toISOString();

    // Conferência: operador informa quanto contou; sistema compara com espécie calculada
    const dinheiro_contado = body?.dinheiro_contado ?? (resumo.especie_calculada ?? 0);
    const diferenca = dinheiro_contado - (resumo.especie_calculada ?? 0);
    const destinacao_fechamento = {
      dinheiro_contado,
      especie_calculada: resumo.especie_calculada,
      diferenca,
      por_pagamento: resumo.por_pagamento,
      conferencia_aprovada: false,
    };

    await this.supabase.client.from('caixas')
      .update({
        status: 'fechado', fechado_em, resumo, destinacao_fechamento,
        fechado_com_pendencias: temPendencias,
        pendencias_fechamento: temPendencias ? situacao : null,
      })
      .eq('id', caixa.id);

    // Sem caixa aberto não há como aceitar pedidos/comandas — fecha o restaurante junto
    await this.updateAparencia(restaurantId, { aberto: false });

    // saldo_caixa = dinheiro contado (o que vai pro cofre para o próximo caixa)
    await this.supabase.client.from('restaurants')
      .update({ saldo_caixa: Math.max(0, dinheiro_contado) }).eq('id', restaurantId);

    // Fechar o caixa é fim de expediente: desativa TODO garçom do estabelecimento,
    // não só os que tinham turno aberto (um garçom pode estar logado sem nunca ter
    // aberto uma comanda, e mesmo assim precisa reativação manual pro próximo turno).
    // Encerra o turno de quem ainda estava aberto primeiro (gera o resumo/histórico
    // do dia); o UPDATE em massa que segue cobre geral, inclusive quem não tinha turno.
    for (const turno of situacao.garcons_turno_aberto) {
      await this.garcomTurnoService.encerrarTurno(turno.garcom_id, restaurantId, {
        conferido: false,
        observacao: 'Turno encerrado automaticamente no fechamento do caixa',
      }).catch(() => {}); // falha isolada num garçom não pode travar o fechamento do caixa
    }
    await this.supabase.client.from('garcons').update({ ativo: false }).eq('restaurant_id', restaurantId);

    return {
      fechamento: {
        id: caixa.id, aberto_em: caixa.aberto_em, fechado_em, nome_operador: caixa.nome_operador,
        valor_inicial: caixa.valor_inicial, saidas, resumo, destinacao_fechamento,
        fechado_com_pendencias: temPendencias,
      },
    };
  }

  async aprovarConferencia(restaurantId: number, caixaId: number) {
    const { data: caixa } = await this.supabase.client
      .from('caixas').select('id, destinacao_fechamento')
      .eq('id', caixaId).eq('restaurant_id', restaurantId).maybeSingle();
    if (!caixa) throw new NotFoundException('Caixa não encontrado');
    const dest = { ...(caixa.destinacao_fechamento ?? {}), conferencia_aprovada: true, aprovado_em: new Date().toISOString() };
    const { error } = await this.supabase.client.from('caixas').update({ destinacao_fechamento: dest }).eq('id', caixaId);
    if (error) throw error;
    return { aprovado: true };
  }

  async fecharComTransferencia(restaurantId: number, body: { nome_operador: string; valor_inicial?: number }) {
    if (!body.nome_operador?.trim()) throw new BadRequestException('Nome do operador do novo caixa é obrigatório');

    const { data: caixa } = await this.supabase.client
      .from('caixas').select('*').eq('restaurant_id', restaurantId)
      .in('status', ['aberto', 'expirado']).maybeSingle();

    if (!caixa) throw new NotFoundException('Nenhum caixa aberto para fechar');

    // Fechar caixa atual (com resumo)
    const { data: todosPedidos } = await this.supabase.client
      .from('orders').select('id, total, status, payment_method, canal, created_at, entrega_pagamento, numero_comanda, cliente_mesa_nome, mesas(numero, nome)')
      .or(`caixa_id.eq.${caixa.id},and(caixa_id.is.null,created_at.gte.${caixa.aberto_em})`);

    const saidas = (caixa.saidas ?? []) as any[];
    const pagamentosPorComanda = await this.buscarPagamentosPorComanda(todosPedidos ?? []);
    const cortesiasPorComanda = await this.buscarCortesiasPorComanda(todosPedidos ?? []);
    const resumo = this.calcularResumo(todosPedidos ?? [], saidas, caixa.valor_inicial, [], pagamentosPorComanda, cortesiasPorComanda);
    const fechado_em = new Date().toISOString();
    await this.supabase.client.from('caixas')
      .update({ status: 'fechado', fechado_em, resumo }).eq('id', caixa.id);

    // Abrir novo caixa
    const { data: novoCaixa, error } = await this.supabase.client
      .from('caixas')
      .insert({ restaurant_id: restaurantId, nome_operador: body.nome_operador.trim(), valor_inicial: body.valor_inicial ?? 0 })
      .select('*').single();
    if (error) throw error;

    // Zerar saldo_caixa — novo caixa está aberto, valor físico está dentro dele
    await this.supabase.client.from('restaurants').update({ saldo_caixa: 0 }).eq('id', restaurantId);

    // Transferir pedidos e comandas abertos para o novo caixa (troca de turno não bloqueia, leva o que está em aberto)
    await this.supabase.client
      .from('orders')
      .update({ caixa_id: novoCaixa.id })
      .eq('restaurant_id', restaurantId)
      .in('status', [...this.STATUS_ABERTOS, ...this.COMANDA_STATUS_ABERTOS])
      .eq('caixa_id', caixa.id);

    return {
      fechamento: { id: caixa.id, aberto_em: caixa.aberto_em, fechado_em, nome_operador: caixa.nome_operador, resumo },
      novo_caixa: novoCaixa,
    };
  }

  async getCaixaHistorico(restaurantId: number) {
    const { data, error } = await this.supabase.client
      .from('caixas')
      .select('id, nome_operador, valor_inicial, status, aberto_em, fechado_em, resumo, destinacao_fechamento')
      .eq('restaurant_id', restaurantId)
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) throw error;
    return { historico: data ?? [] };
  }

  async getCaixaDetalhe(restaurantId: number, caixaId: number) {
    const { data: caixa, error } = await this.supabase.client
      .from('caixas').select('*').eq('id', caixaId).eq('restaurant_id', restaurantId).maybeSingle();
    if (error) throw error;
    if (!caixa) throw new NotFoundException('Caixa não encontrado');

    const { data: pedidos } = await this.supabase.client
      .from('orders')
      .select('id, total, status, payment_method, created_at, customers(name)')
      .or(`caixa_id.eq.${caixa.id},and(caixa_id.is.null,created_at.gte.${caixa.aberto_em})`)
      .order('created_at', { ascending: false });

    return { caixa, pedidos: pedidos ?? [] };
  }

  // Recibo de sangria/adição — mesmo mecanismo do recibo de venda (ver
  // SalaoService.imprimirReciboSeConfigurado): impressora dedicada configurada em
  // Config, senão devolve pro front cair no fallback de impressão do navegador.
  private async imprimirReciboMovimento(
    restaurantId: number,
    tipo: 'Sangria' | 'Adição',
    movimento: { descricao: string; valor: number; meio?: string },
    nomeOperador?: string | null,
  ): Promise<{ via: 'agente' } | { via: 'navegador' }> {
    const { data: restaurante } = await this.supabase.client
      .from('restaurants')
      .select('name, sangria_acrescimo_impressora_id')
      .eq('id', restaurantId)
      .maybeSingle();
    const impressoraId = (restaurante as any)?.sangria_acrescimo_impressora_id;
    if (!impressoraId) return { via: 'navegador' };

    const { data: impressora } = await this.supabase.client
      .from('impressoras')
      .select('id, nome_sistema, espaco_corte_linhas, espaco_inicio_linhas')
      .eq('id', impressoraId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!impressora?.nome_sistema) return { via: 'navegador' };

    const fmt = (v: number) => v.toFixed(2).replace('.', ',');
    const MEIO_LABEL: Record<string, string> = { dinheiro: 'Dinheiro', pix: 'PIX', transferencia: 'Transferência', cartao: 'Cartão' };
    const conteudo = [
      restaurante?.name ?? 'RESTAURANTE',
      `RECIBO DE ${tipo.toUpperCase()}`,
      new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }),
      '--------------------------------',
      `Descrição: ${movimento.descricao}`,
      `Meio: ${MEIO_LABEL[movimento.meio ?? 'dinheiro'] ?? movimento.meio}`,
      nomeOperador ? `Operador: ${nomeOperador}` : null,
      '--------------------------------',
      `Valor: R$ ${fmt(movimento.valor)}`,
    ].filter((l): l is string => l !== null).join('\n');

    await this.supabase.client.from('impressao_jobs').insert({
      restaurant_id: restaurantId,
      impressora_id: impressoraId,
      conteudo: aplicarEspacoInicio(aplicarEspacoCorte(conteudo, (impressora as any).espaco_corte_linhas), (impressora as any).espaco_inicio_linhas),
    });
    return { via: 'agente' };
  }

  async adicionarSaida(restaurantId: number, body: { descricao: string; valor: number; meio?: string }) {
    if (!body.valor || body.valor <= 0) throw new BadRequestException('Valor da saída deve ser maior que zero');
    if (!body.descricao?.trim()) throw new BadRequestException('Descrição da saída é obrigatória');

    const { data: caixa } = await this.supabase.client
      .from('caixas').select('id, nome_operador, valor_inicial, entradas, saidas').eq('restaurant_id', restaurantId).eq('status', 'aberto').maybeSingle();
    if (!caixa) throw new NotFoundException('Nenhum caixa aberto');

    // Sangria em espécie não pode passar do que tem fisicamente no caixa — sangria em
    // pix/transferência/cartão não mexe no dinheiro físico, então não trava por saldo.
    if (!body.meio || body.meio === 'dinheiro') {
      const emDinheiro = (arr: any[]) => ((arr ?? []) as any[])
        .filter((x) => !x.meio || x.meio === 'dinheiro')
        .reduce((s: number, x: any) => s + (x.valor ?? 0), 0);
      const saldoEspecie = (caixa.valor_inicial ?? 0) + emDinheiro(caixa.entradas) - emDinheiro(caixa.saidas);
      if (Number(body.valor) > saldoEspecie) {
        throw new BadRequestException(
          `Caixa não tem saldo em espécie suficiente pra essa sangria (disponível: R$ ${saldoEspecie.toFixed(2)}). Registre uma Adição antes.`,
        );
      }
    }

    const saidas = (caixa.saidas ?? []) as any[];
    const nova: any = { descricao: body.descricao.trim(), valor: Number(body.valor), criado_em: new Date().toISOString() };
    if (body.meio) nova.meio = body.meio;
    const { error } = await this.supabase.client.from('caixas').update({ saidas: [...saidas, nova] }).eq('id', caixa.id);
    if (error) throw error;

    const recibo = await this.imprimirReciboMovimento(restaurantId, 'Sangria', nova, caixa.nome_operador);
    return { ...nova, caixa_id: caixa.id, recibo };
  }

  // Remove uma saída específica do caixa (usado pro estorno automático de repasse de
  // garçom) — casa por criado_em porque índice no array pode mudar se outras saídas
  // forem removidas antes.
  private async removerSaidaPorCriadoEm(restaurantId: number, caixaId: number, criadoEm: string) {
    const { data: caixa } = await this.supabase.client
      .from('caixas').select('id, saidas').eq('id', caixaId).eq('restaurant_id', restaurantId).eq('status', 'aberto').maybeSingle();
    if (!caixa) throw new BadRequestException('O caixa desse lançamento já foi fechado — não é possível estornar automaticamente.');

    const saidas = (caixa.saidas ?? []) as any[];
    const novasSaidas = saidas.filter((s) => s.criado_em !== criadoEm);
    const { error } = await this.supabase.client.from('caixas').update({ saidas: novasSaidas }).eq('id', caixa.id);
    if (error) throw error;
  }

  // Estorna uma saída lançada por engano (ex: sangria automática de gorjeta que não devia
  // existir) — remove o registro do array e o valor volta a contar no saldo do caixa.
  async estornarSaida(restaurantId: number, index: number) {
    const { data: caixa } = await this.supabase.client
      .from('caixas').select('id, saidas').eq('restaurant_id', restaurantId).eq('status', 'aberto').maybeSingle();
    if (!caixa) throw new NotFoundException('Nenhum caixa aberto');

    const saidas = (caixa.saidas ?? []) as any[];
    if (index < 0 || index >= saidas.length) throw new BadRequestException('Saída não encontrada');

    const novasSaidas = saidas.filter((_, i) => i !== index);
    const { error } = await this.supabase.client.from('caixas').update({ saidas: novasSaidas }).eq('id', caixa.id);
    if (error) throw error;
    return { ok: true };
  }

  async adicionarEntrada(restaurantId: number, body: { descricao: string; valor: number; meio?: string }) {
    if (!body.valor || body.valor <= 0) throw new BadRequestException('Valor da entrada deve ser maior que zero');
    if (!body.descricao?.trim()) throw new BadRequestException('Descrição da entrada é obrigatória');

    const { data: caixa } = await this.supabase.client
      .from('caixas').select('id, nome_operador, entradas').eq('restaurant_id', restaurantId).eq('status', 'aberto').maybeSingle();
    if (!caixa) throw new NotFoundException('Nenhum caixa aberto');

    const entradas = (caixa.entradas ?? []) as any[];
    const nova: any = { descricao: body.descricao.trim(), valor: Number(body.valor), criado_em: new Date().toISOString() };
    if (body.meio) nova.meio = body.meio;
    const { error } = await this.supabase.client.from('caixas').update({ entradas: [...entradas, nova] }).eq('id', caixa.id);
    if (error) throw error;

    const recibo = await this.imprimirReciboMovimento(restaurantId, 'Adição', nova, caixa.nome_operador);
    return { ...nova, recibo };
  }

  async relatorioFretes(restaurantId: number, periodo: 'hoje' | 'semana' | 'mes' | 'ano' | 'tudo') {
    const agora = new Date();
    let dataInicio: string | null = null;

    if (periodo === 'hoje') {
      const d = new Date(agora); d.setHours(0, 0, 0, 0);
      dataInicio = d.toISOString();
    } else if (periodo === 'semana') {
      const d = new Date(agora); d.setDate(d.getDate() - 7);
      dataInicio = d.toISOString();
    } else if (periodo === 'mes') {
      const d = new Date(agora); d.setDate(1); d.setHours(0, 0, 0, 0);
      dataInicio = d.toISOString();
    } else if (periodo === 'ano') {
      const d = new Date(agora); d.setMonth(0, 1); d.setHours(0, 0, 0, 0);
      dataInicio = d.toISOString();
    }

    let q = this.supabase.client
      .from('orders')
      .select('id, total, frete_cobrado, troco_para, payment_method, status, created_at, motoboy_id, motoboys(name)')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'delivered');

    if (dataInicio) q = q.gte('created_at', dataInicio);

    const { data: pedidos, error } = await q.order('created_at', { ascending: false });
    if (error) throw error;

    const todos = pedidos ?? [];
    const total_fretes = todos.reduce((s: number, p: any) => s + parseFloat(p.frete_cobrado ?? 0), 0);
    const total_troco = todos.reduce((s: number, p: any) => {
      const troco = parseFloat(p.troco_para ?? 0) - parseFloat(p.total ?? 0);
      return s + (troco > 0 ? troco : 0);
    }, 0);
    const qtd_entregas = todos.length;

    // Agrupamento por motoboy
    const porMotoboy: Record<string, any> = {};
    for (const p of todos) {
      const nome = (p.motoboys as any)?.name ?? 'Sem motoboy';
      const mid = p.motoboy_id ?? 0;
      const key = String(mid);
      if (!porMotoboy[key]) porMotoboy[key] = { motoboy_id: mid, nome, fretes: 0, troco: 0, entregas: 0 };
      porMotoboy[key].fretes += parseFloat(p.frete_cobrado ?? 0);
      const troco = parseFloat(p.troco_para ?? 0) - parseFloat(p.total ?? 0);
      porMotoboy[key].troco += troco > 0 ? troco : 0;
      porMotoboy[key].entregas += 1;
    }

    // Agrupamento por dia
    const porDia: Record<string, any> = {};
    for (const p of todos) {
      const dia = new Date(p.created_at).toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit', year: 'numeric' });
      if (!porDia[dia]) porDia[dia] = { dia, fretes: 0, troco: 0, entregas: 0 };
      porDia[dia].fretes += parseFloat(p.frete_cobrado ?? 0);
      const troco = parseFloat(p.troco_para ?? 0) - parseFloat(p.total ?? 0);
      porDia[dia].troco += troco > 0 ? troco : 0;
      porDia[dia].entregas += 1;
    }

    return {
      periodo,
      total_fretes: parseFloat(total_fretes.toFixed(2)),
      total_troco: parseFloat(total_troco.toFixed(2)),
      qtd_entregas,
      por_motoboy: Object.values(porMotoboy),
      por_dia: Object.values(porDia),
    };
  }

  async setFreteGratis(restaurantId: number, pedidoId: number) {
    const { data: pedido, error: errGet } = await this.supabase.client
      .from('orders')
      .select('id, total, frete_cobrado, frete_excedente_cobrado, status')
      .eq('id', pedidoId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();

    if (errGet) throw errGet;
    if (!pedido) throw new NotFoundException('Pedido não encontrado');
    if (['delivered', 'canceled'].includes(pedido.status)) {
      throw new BadRequestException('Não é possível alterar pedido finalizado');
    }

    const frete = parseFloat(pedido.frete_cobrado ?? 0);
    const excedente = parseFloat(pedido.frete_excedente_cobrado ?? 0);
    if (frete === 0 && excedente === 0) return { message: 'Frete já é zero', pedido };

    // "Frete grátis" zera o frete fixo e o excedente de distância juntos — grátis é grátis.
    const novoTotal = parseFloat((Number(pedido.total) - frete - excedente).toFixed(2));

    const { data, error } = await this.supabase.client
      .from('orders')
      .update({ frete_cobrado: 0, frete_excedente_cobrado: 0, total: novoTotal })
      .eq('id', pedidoId)
      .eq('restaurant_id', restaurantId)
      .select('id, total, frete_cobrado, frete_excedente_cobrado')
      .single();

    if (error) throw error;
    return data;
  }

  async setTrocoPara(restaurantId: number, pedidoId: number, trocoPara: number) {
    if (!trocoPara || trocoPara <= 0) throw new BadRequestException('Valor inválido');
    const { data, error } = await this.supabase.client
      .from('orders')
      .update({ troco_para: trocoPara })
      .eq('id', pedidoId)
      .eq('restaurant_id', restaurantId)
      .select('id, total, troco_para');
    if (error) throw error;
    if (!data?.length) throw new NotFoundException('Pedido não encontrado');
    return data[0];
  }

  async uploadImage(folder: string, file: Express.Multer.File) {
    const ext = (file.originalname.split('.').pop() ?? 'jpg').toLowerCase();
    const chave = `${folder}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;

    await this.r2.enviarArquivo(chave, file.buffer, file.mimetype);

    const url = this.r2.montarUrlPublica(chave);
    if (!url) {
      throw new Error(
        'R2_PUBLIC_BASE_URL não configurada — upload foi gravado no R2, mas falta domínio público pra servir a imagem.',
      );
    }
    return { url };
  }

  async setupStorage() {
    const BUCKET = 'restaurante-imagens';
    const { data: buckets } = await this.supabase.client.storage.listBuckets();
    const exists = (buckets ?? []).some((b: any) => b.id === BUCKET);

    if (!exists) {
      const { error } = await this.supabase.client.storage.createBucket(BUCKET, {
        public: true,
        fileSizeLimit: 5 * 1024 * 1024,
        allowedMimeTypes: ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'],
      });
      if (error) throw error;
    }
    return { ok: true, bucket: BUCKET, criado: !exists };
  }

  async getRelatorio(restaurantId: number, de: string, ate: string) {
    const { data: orders, error } = await this.supabase.client
      .from('orders')
      .select('id, total, status, payment_method, canal, created_at, customer_id, gorjeta_valor, entrega_pagamento, customers(name), mesa_id, cliente_mesa_nome, numero_comanda, mesas(numero, nome), garcom_id, aberto_por_nome, garcons(nome)')
      .eq('restaurant_id', restaurantId)
      .gte('created_at', de)
      .lte('created_at', ate)
      .order('created_at', { ascending: false });

    if (error) throw error;

    const { data: repassesPeriodo } = await this.supabase.client
      .from('garcom_repasses')
      .select('valor_gorjeta, valor_comissao')
      .eq('restaurant_id', restaurantId)
      .gte('pago_em', de)
      .lte('pago_em', ate);
    const total_gorjetas_pagas = (repassesPeriodo ?? []).reduce((s: number, r: any) => s + (r.valor_gorjeta ?? 0), 0);
    const total_comissoes_pagas = (repassesPeriodo ?? []).reduce((s: number, r: any) => s + (r.valor_comissao ?? 0), 0);

    const orderIds = (orders ?? []).map((o: any) => o.id);

    if (orderIds.length === 0) {
      const { data: caixasVazio } = await this.supabase.client
        .from('caixas').select('id, saidas').eq('restaurant_id', restaurantId)
        .lte('aberto_em', ate).or(`fechado_em.is.null,fechado_em.gte.${de}`);
      const deD = new Date(de); const ateD = new Date(ate);
      const saidasVazio: any[] = [];
      for (const c of (caixasVazio ?? [])) {
        for (const s of (c.saidas ?? [])) {
          const d = new Date(s.criado_em);
          if (d >= deD && d <= ateD) saidasVazio.push(s);
        }
      }
      const totalSaidasVazio = saidasVazio.reduce((sum, s) => sum + (s.valor ?? 0), 0);
      return {
        pedidos: [],
        saidas: saidasVazio,
        fluxo_caixa: [],
        resumo: { total_pedidos: 0, entregues: 0, cancelados: 0, em_andamento: 0, total_vendas: 0, ticket_medio: 0, por_pagamento: {}, total_saidas: totalSaidasVazio, total_comissao: 0, total_gorjeta: 0, total_gorjetas_pagas, total_comissoes_pagas, total_troco: 0, saldo_liquido: -totalSaidasVazio, total_cortesias: 0, cortesias_itens: [] },
      };
    }

    const { data: allItems } = await this.supabase.client
      .from('order_items')
      .select('id, order_id, product_id, quantity, unit_price, combo_nome, cortesia')
      .in('order_id', orderIds);

    const productIds = [...new Set<number>((allItems ?? []).map((i: any) => i.product_id))];
    const { data: allProds } = productIds.length > 0
      ? await this.supabase.client.from('products').select('id, name').in('id', productIds)
      : { data: [] };

    const prodMap = Object.fromEntries((allProds ?? []).map((p: any) => [p.id, p.name]));
    const itemsByOrder = (allItems ?? []).reduce((acc: any, item: any) => {
      if (!acc[item.order_id]) acc[item.order_id] = [];
      acc[item.order_id].push({ ...item, product_name: prodMap[item.product_id] ?? `#${item.product_id}` });
      return acc;
    }, {});

    const pedidos = (orders ?? []).map((o: any) => ({ ...o, itens: itemsByOrder[o.id] ?? [] }));

    const entregues = pedidos.filter((p: any) => this.STATUS_VENDA_FINALIZADA.includes(p.status));
    // Mesma regra de calcularResumo (caixa atual/histórico): item cortesia aparece pro
    // cliente ver o que recebeu, mas não entra em total_vendas — só no resumo à parte.
    const cortesias_itens: { order_id: number; numero_comanda: number | null; mesa: string | null; cliente_nome: string | null; nome: string; quantity: number; unit_price: number; valor: number; criado_em: string | null }[] = [];
    for (const p of entregues) {
      for (const item of p.itens ?? []) {
        if (!item.cortesia) continue;
        cortesias_itens.push({
          order_id: p.id,
          numero_comanda: p.numero_comanda ?? null,
          mesa: p.mesas?.nome ?? (p.mesas?.numero != null ? `Mesa ${p.mesas.numero}` : null),
          cliente_nome: p.customers?.name ?? p.cliente_mesa_nome ?? null,
          nome: item.combo_nome ?? item.product_name,
          quantity: item.quantity,
          unit_price: item.unit_price,
          valor: parseFloat((item.quantity * item.unit_price).toFixed(2)),
          criado_em: p.created_at ?? null,
        });
      }
    }
    const total_cortesias = parseFloat(cortesias_itens.reduce((s, i) => s + i.valor, 0).toFixed(2));
    const cancelados = pedidos.filter((p: any) => p.status === 'canceled');
    const em_andamento = pedidos.filter((p: any) => !['canceled', 'delivered', 'paga'].includes(p.status));
    const nao_cancelados = pedidos.filter((p: any) => p.status !== 'canceled');
    const total_vendas = entregues.reduce((s: number, p: any) => s + (p.total ?? 0), 0);
    const pagamentosPorComandaRelatorio = await this.buscarPagamentosPorComanda(nao_cancelados);
    const por_pagamento = nao_cancelados.reduce((acc: any, p: any) => {
      const pagamentosComanda = p.canal === 'presencial' ? pagamentosPorComandaRelatorio.get(p.id) : undefined;
      if (pagamentosComanda?.length) {
        for (const pag of pagamentosComanda) {
          const m = pag.forma_pagamento ?? 'unknown';
          if (!acc[m]) acc[m] = { count: 0, total: 0 };
          acc[m].count++;
          acc[m].total += pag.valor ?? 0;
          const taxa = pag.taxa_cartao_valor ?? 0;
          if (taxa > 0) {
            if (!acc['taxa_cartao']) acc['taxa_cartao'] = { count: 0, total: 0 };
            acc['taxa_cartao'].count++;
            acc['taxa_cartao'].total += taxa;
          }
        }
        return acc;
      }
      const m = p.payment_method ?? 'unknown';
      if (!acc[m]) acc[m] = { count: 0, total: 0 };
      acc[m].count++;
      acc[m].total += p.total ?? 0;
      return acc;
    }, {} as Record<string, { count: number; total: number }>);

    // Saídas e entradas de caixas que se sobrepõem ao período
    const { data: caixasPeriodo } = await this.supabase.client
      .from('caixas')
      .select('id, saidas, entradas')
      .eq('restaurant_id', restaurantId)
      .lte('aberto_em', ate)
      .or(`fechado_em.is.null,fechado_em.gte.${de}`);

    const deDate = new Date(de);
    const ateDate = new Date(ate);
    const saidas: any[] = [];
    const entradas: any[] = [];
    for (const c of (caixasPeriodo ?? [])) {
      for (const s of (c.saidas ?? [])) {
        const d = new Date(s.criado_em);
        if (d >= deDate && d <= ateDate) saidas.push(s);
      }
      for (const e of (c.entradas ?? [])) {
        const d = new Date(e.criado_em);
        if (d >= deDate && d <= ateDate) entradas.push(e);
      }
    }
    const total_saidas = saidas.reduce((sum, s) => sum + (s.valor ?? 0), 0);
    const total_entradas = entradas.reduce((sum, e) => sum + (e.valor ?? 0), 0);

    // Comissão paga aos garçons no período (lançada no fechamento de cada comanda).
    const { data: comissoesPeriodo } = orderIds.length
      ? await this.supabase.client
          .from('garcom_comissoes_lancamentos')
          .select('valor_calculado')
          .in('order_id', orderIds)
      : { data: [] as any[] };
    const total_comissao = (comissoesPeriodo ?? []).reduce((s: number, c: any) => s + (c.valor_calculado ?? 0), 0);

    const total_gorjeta = entregues.reduce((s: number, p: any) => s + (p.gorjeta_valor ?? 0), 0);

    // Fluxo de caixa detalhado: cada pagamento individual, discriminado por forma e origem
    // (garçom/estabelecimento pra comanda, delivery pra pedido de entrega).
    const fluxo_caixa: any[] = [];
    let total_troco = 0;
    for (const p of nao_cancelados) {
      const cliente_nome = p.customers?.name ?? p.cliente_mesa_nome ?? null;
      const pagamentosComanda = p.canal === 'presencial' ? pagamentosPorComandaRelatorio.get(p.id) : undefined;
      if (pagamentosComanda?.length) {
        for (const pag of pagamentosComanda) {
          const atendente_nome = pag.origem === 'garcom' ? (p.garcons?.nome ?? '—') : pag.origem === 'estabelecimento' ? (p.aberto_por_nome ?? 'Balcão') : null;
          fluxo_caixa.push({ order_id: p.id, forma_pagamento: pag.forma_pagamento, origem: pag.origem, valor: pag.valor, troco: pag.troco, criado_em: pag.criado_em, taxa_cartao_valor: pag.taxa_cartao_valor ?? 0, cliente_nome, atendente_nome });
          total_troco += pag.troco ?? 0;
        }
      } else {
        const taxaCartaoDelivery = p.entrega_pagamento?.taxa_cartao_valor ?? 0;
        fluxo_caixa.push({ order_id: p.id, forma_pagamento: p.payment_method ?? 'unknown', origem: 'delivery', valor: p.total ?? 0, troco: 0, criado_em: p.created_at, taxa_cartao_valor: taxaCartaoDelivery, cliente_nome, atendente_nome: null });
      }
    }
    fluxo_caixa.sort((a, b) => new Date(a.criado_em).getTime() - new Date(b.criado_em).getTime());

    return {
      pedidos,
      saidas,
      entradas,
      fluxo_caixa,
      resumo: {
        total_pedidos: pedidos.length,
        entregues: entregues.length,
        cancelados: cancelados.length,
        em_andamento: em_andamento.length,
        total_vendas,
        ticket_medio: entregues.length > 0 ? total_vendas / entregues.length : 0,
        por_pagamento,
        total_saidas,
        total_entradas,
        total_comissao,
        total_gorjeta,
        total_gorjetas_pagas,
        total_comissoes_pagas,
        total_troco,
        saldo_liquido: total_vendas - total_saidas,
        total_cortesias,
        cortesias_itens,
      },
    };
  }

  // Relatório Garçom: total vendido/comissão/gorjeta são recortados pelo período (de/ate);
  // comandas abertas/pendentes são estado atual (live), não faz sentido filtrar por data
  // já que uma comanda aberta hoje pode ter sido criada ontem.
  async getRelatorioGarcom(restaurantId: number, de: string, ate: string) {
    const { data: garcons } = await this.supabase.client
      .from('garcons')
      .select('id, nome')
      .eq('restaurant_id', restaurantId);

    const { data: pedidos } = await this.supabase.client
      .from('orders')
      .select('id, total, status, canal, garcom_id, gorjeta_valor, created_at, numero_comanda, mesa_id, cliente_mesa_nome, customer_id, mesas(numero, nome), customers(name)')
      .eq('restaurant_id', restaurantId)
      .eq('canal', 'presencial')
      .not('garcom_id', 'is', null)
      .gte('created_at', de)
      .lte('created_at', ate);

    const orderIds = (pedidos ?? []).map((p: any) => p.id);
    const { data: comissoes } = orderIds.length
      ? await this.supabase.client
          .from('garcom_comissoes_lancamentos')
          .select('garcom_id, order_id, valor_calculado')
          .in('order_id', orderIds)
      : { data: [] as any[] };

    const pagamentosPorComanda = await this.buscarPagamentosPorComanda(pedidos ?? []);

    const { data: comandasAtuais } = await this.supabase.client
      .from('orders')
      .select('id, garcom_id, status')
      .eq('restaurant_id', restaurantId)
      .eq('canal', 'presencial')
      .not('garcom_id', 'is', null)
      .in('status', this.COMANDA_STATUS_ABERTOS);

    const porGarcom = new Map<number, any>();
    for (const g of (garcons ?? []) as any[]) {
      porGarcom.set(g.id, {
        garcom_id: g.id,
        nome: g.nome,
        total_vendido: 0,
        total_comissao: 0,
        total_gorjeta: 0,
        comandas_abertas: 0,
        comandas_pendentes: 0,
      });
    }

    for (const p of (pedidos ?? []) as any[]) {
      if (p.status !== 'paga') continue;
      const row = porGarcom.get(p.garcom_id);
      if (!row) continue;
      row.total_vendido += p.total ?? 0;
      row.total_gorjeta += p.gorjeta_valor ?? 0;
      // Troco que o cliente deixou pro garçom (ver troco_e_gorjeta em comanda_pagamentos)
      // conta como gorjeta de verdade no repasse, mesmo nunca tendo entrado em
      // orders.gorjeta_valor (aquele campo só existe pro fechamento final via `pagar`).
      const pagamentosComanda = pagamentosPorComanda.get(p.id) ?? [];
      row.total_gorjeta += pagamentosComanda.reduce((s, pg) => s + (pg.troco_e_gorjeta ? pg.troco : 0), 0);
    }

    for (const c of (comissoes ?? []) as any[]) {
      const row = porGarcom.get(c.garcom_id);
      if (!row) continue;
      row.total_comissao += c.valor_calculado ?? 0;
    }

    // Produto favorito de cada garçom: agrega quantidade/receita por produto entre as
    // comandas pagas do período, reaproveitando o mesmo padrão de prodMap do getRelatorio.
    const pedidosPagos = (pedidos ?? []).filter((p: any) => p.status === 'paga');
    const garcomPorOrderId = new Map<number, number>(pedidosPagos.map((p: any) => [p.id, p.garcom_id]));
    const orderIdsPagos = pedidosPagos.map((p: any) => p.id);
    const { data: itemsGarcom } = orderIdsPagos.length
      ? await this.supabase.client
          .from('order_items')
          .select('order_id, product_id, quantity, unit_price')
          .in('order_id', orderIdsPagos)
      : { data: [] as any[] };

    const productIdsGarcom = [...new Set<number>((itemsGarcom ?? []).map((i: any) => i.product_id))];
    const { data: produtosGarcom } = productIdsGarcom.length
      ? await this.supabase.client.from('products').select('id, name').in('id', productIdsGarcom)
      : { data: [] as any[] };
    const prodNomeMap = Object.fromEntries((produtosGarcom ?? []).map((p: any) => [p.id, p.name]));

    const produtosPorGarcom = new Map<number, Map<number, { name: string; quantidade: number; receita: number }>>();
    for (const i of (itemsGarcom ?? []) as any[]) {
      const garcomId = garcomPorOrderId.get(i.order_id);
      if (!garcomId || !porGarcom.has(garcomId)) continue;
      if (!produtosPorGarcom.has(garcomId)) produtosPorGarcom.set(garcomId, new Map());
      const mapaProdutos = produtosPorGarcom.get(garcomId)!;
      if (!mapaProdutos.has(i.product_id)) {
        mapaProdutos.set(i.product_id, { name: prodNomeMap[i.product_id] ?? `#${i.product_id}`, quantidade: 0, receita: 0 });
      }
      const row = mapaProdutos.get(i.product_id)!;
      row.quantidade += i.quantity ?? 0;
      row.receita += (i.quantity ?? 0) * (i.unit_price ?? 0);
    }
    for (const [garcomId, mapaProdutos] of produtosPorGarcom) {
      porGarcom.get(garcomId).produtos = [...mapaProdutos.values()]
        .sort((a, b) => b.quantidade - a.quantidade)
        .slice(0, 5);
    }
    for (const row of porGarcom.values()) {
      if (!row.produtos) row.produtos = [];
    }

    for (const c of (comandasAtuais ?? []) as any[]) {
      const row = porGarcom.get(c.garcom_id);
      if (!row) continue;
      if (c.status === 'aberta') row.comandas_abertas++;
      if (c.status === 'fechada_garcom') row.comandas_pendentes++;
    }

    const { data: repasses } = await this.supabase.client
      .from('garcom_repasses')
      .select('id, garcom_id, valor_gorjeta, valor_comissao, pago_em')
      .eq('restaurant_id', restaurantId)
      .eq('periodo_de', de)
      .eq('periodo_ate', ate);
    const repassePorGarcom = new Map<number, any>((repasses ?? []).map((r: any) => [r.garcom_id, r]));
    for (const row of porGarcom.values()) {
      row.repasse = repassePorGarcom.get(row.garcom_id) ?? null;
    }

    const nomeGarcom = new Map<number, string>((garcons ?? []).map((g: any) => [g.id, g.nome]));
    const vendas = (pedidos ?? [])
      .filter((p: any) => p.status === 'paga')
      .map((p: any) => {
        const pagamentos = pagamentosPorComanda.get(p.id) ?? [];
        const taxa_cartao = pagamentos.reduce((s, pg) => s + (pg.taxa_cartao_valor ?? 0), 0);
        // Prejuízo da taxa de cartão não cobrada do cliente (ver taxa_cartao_nao_paga em
        // registrarPagamento) — a maquininha desconta de qualquer jeito, então isso é
        // dinheiro que o estabelecimento não vai ver, mostrado à parte pra não parecer
        // erro de contagem no fechamento.
        const taxa_cartao_prejuizo = pagamentos.reduce((s, pg) => s + (pg.taxa_cartao_prejuizo ?? 0), 0);
        // Troco que o cliente deixou pro garçom conta como gorjeta de verdade, mesmo nunca
        // tendo entrado em orders.gorjeta_valor (só existe pro fechamento final via `pagar`).
        const trocoGorjeta = pagamentos.reduce((s, pg) => s + (pg.troco_e_gorjeta ? pg.troco : 0), 0);
        const formas_pagamento = pagamentos.length
          ? [...new Set(pagamentos.map((pg) => pg.forma_pagamento))].join(' + ')
          : null;
        const gorjeta = (p.gorjeta_valor ?? 0) + trocoGorjeta;
        return {
          order_id: p.id,
          numero_comanda: p.numero_comanda,
          garcom_id: p.garcom_id,
          garcom_nome: nomeGarcom.get(p.garcom_id) ?? '—',
          mesa_numero: p.mesas?.numero ?? null,
          mesa_nome: p.mesas?.nome ?? null,
          // Nome digitado nessa comanda em específico é o dado real da venda — vem
          // primeiro. `customers.name` só serve de fallback: se o telefone bater com
          // um cliente já cadastrado (resolverOuCriarClienteComanda, salao.service.ts),
          // o customer_id é reaproveitado mas o cadastro NUNCA é renomeado, então usar
          // o nome do cadastro aqui mostrava o nome de uma comanda antiga (ex.: garçom
          // reaproveitando o mesmo telefone pra clientes diferentes) em vez do cliente
          // de fato atendido nesta venda.
          cliente_nome: p.cliente_mesa_nome ?? p.customers?.name ?? null,
          data: p.created_at,
          total: p.total ?? 0,
          gorjeta,
          taxa_cartao,
          taxa_cartao_prejuizo,
          formas_pagamento,
          total_geral: (p.total ?? 0) + gorjeta + taxa_cartao,
        };
      })
      .sort((a, b) => new Date(a.data).getTime() - new Date(b.data).getTime());

    // Sessões (turnos) de trabalho fechadas no período — pra tela do dono mostrar se o
    // garçom já conferiu/aceitou os valores daquele intervalo (ver garcom-turno.service.ts).
    const { data: turnos } = await this.supabase.client
      .from('garcom_turnos')
      .select('id, garcom_id, aberto_em, fechado_em, resumo, conferido_pelo_garcom, observacao_garcom')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'fechado')
      .gte('fechado_em', de)
      .lte('fechado_em', ate)
      .order('fechado_em', { ascending: false });

    return { garcons: Array.from(porGarcom.values()), vendas, turnos: turnos ?? [] };
  }

  // Dono clica "Marcar como pago" na linha do garçom, pro período em foco no relatório —
  // registra que a gorjeta + comissão calculadas ali já foram repassadas. UNIQUE
  // (garcom_id, periodo_de, periodo_ate) impede marcar duas vezes o mesmo período.
  async registrarRepasseGarcom(
    restaurantId: number,
    garcomId: number,
    body: {
      de: string; ate: string; valor_gorjeta: number; valor_comissao: number;
      valor_dinheiro?: number; valor_pix?: number;
    },
  ) {
    const { data: garcom } = await this.supabase.client
      .from('garcons')
      .select('id, nome')
      .eq('id', garcomId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!garcom) throw new NotFoundException('Garçom não encontrado neste restaurante');

    const total = Number((body.valor_gorjeta ?? 0) + (body.valor_comissao ?? 0));
    const valorDinheiro = Number(body.valor_dinheiro ?? 0);
    const valorPix = Number(body.valor_pix ?? 0);
    if (Math.abs(valorDinheiro + valorPix - total) > 0.01) {
      throw new BadRequestException('Soma dos valores por forma de pagamento não bate com o total a repassar');
    }

    // Repasse em dinheiro sai do caixa igual qualquer outra sangria — precisa de caixa
    // aberto pra vincular a baixa. Repasse em PIX não mexe no caixa físico. Guarda
    // caixa_id + criado_em da saída gerada pra dar pra estornar essa baixa específica
    // depois, se o dono marcar o repasse como "não pago" de novo por engano.
    let saidaCaixaId: number | null = null;
    let saidaCriadoEm: string | null = null;
    if (valorDinheiro > 0) {
      const saida = await this.adicionarSaida(restaurantId, {
        descricao: `Repasse gorjeta/comissão - ${garcom.nome}`,
        valor: valorDinheiro,
        meio: 'dinheiro',
      });
      saidaCaixaId = saida.caixa_id;
      saidaCriadoEm = saida.criado_em;
    }

    const { data, error } = await this.supabase.client
      .from('garcom_repasses')
      .insert({
        restaurant_id: restaurantId,
        garcom_id: garcomId,
        periodo_de: body.de,
        periodo_ate: body.ate,
        valor_gorjeta: body.valor_gorjeta ?? 0,
        valor_comissao: body.valor_comissao ?? 0,
        valor_dinheiro: valorDinheiro,
        valor_pix: valorPix,
        caixa_id: saidaCaixaId,
        saida_criado_em: saidaCriadoEm,
      })
      .select('id, valor_gorjeta, valor_comissao, valor_dinheiro, valor_pix, pago_em')
      .single();

    if (error) {
      // Já tinha dado baixa no caixa — se o registro do repasse falhar (ex: período já
      // marcado por outra aba), desfaz a saída pra não deixar o caixa com sangria órfã.
      if (saidaCaixaId && saidaCriadoEm) {
        await this.removerSaidaPorCriadoEm(restaurantId, saidaCaixaId, saidaCriadoEm).catch(() => {});
      }
      if (error.code === '23505') throw new ConflictException('Esse período já foi marcado como pago pra esse garçom.');
      throw error;
    }
    return data;
  }

  // Reverte um repasse marcado como pago por engano — apaga o registro (o UNIQUE de
  // período libera pra pagar de novo, corrigido) e, se tinha baixa em dinheiro no caixa,
  // estorna essa saída também. Só funciona se o caixa daquela baixa ainda estiver aberto.
  async estornarRepasseGarcom(restaurantId: number, repasseId: number) {
    const { data: repasse, error: erroSelect } = await this.supabase.client
      .from('garcom_repasses')
      .select('id, valor_dinheiro, caixa_id, saida_criado_em')
      .eq('id', repasseId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (erroSelect) throw erroSelect;
    if (!repasse) throw new NotFoundException('Repasse não encontrado');

    if (repasse.valor_dinheiro > 0 && repasse.caixa_id && repasse.saida_criado_em) {
      await this.removerSaidaPorCriadoEm(restaurantId, repasse.caixa_id, repasse.saida_criado_em);
    }

    const { error } = await this.supabase.client.from('garcom_repasses').delete().eq('id', repasseId);
    if (error) throw error;
    return { ok: true };
  }

  // Relatório Motoboy: espelha getRelatorioGarcom, pra conferência + repasse dos ganhos de
  // cada motoboy no período. Motoboys não pertencem a 1 restaurante só (motoboys.restaurant_id
  // é legado 1:1) — a lista de "motoboys deste restaurante" vem da afiliação aceita em
  // motoboy_estabelecimentos. Motoboy não tem gorjeta nem conceito de turno/conferência.
  async getRelatorioMotoboy(restaurantId: number, de: string, ate: string) {
    const { data: afiliacoes } = await this.supabase.client
      .from('motoboy_estabelecimentos')
      .select('motoboy_id, motoboys(id, name)')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'aceito');

    const { data: comissoes } = await this.supabase.client
      .from('motoboy_comissoes')
      .select('id, motoboy_id, pedido_id, tipo, distancia_km, frete_repassado, valor_base, comissao_valor, criado_em')
      .eq('restaurant_id', restaurantId)
      .gte('criado_em', de)
      .lte('criado_em', ate);

    const porMotoboy = new Map<number, any>();
    for (const a of (afiliacoes ?? []) as any[]) {
      const m = a.motoboys;
      if (!m) continue;
      porMotoboy.set(m.id, {
        motoboy_id: m.id,
        nome: m.name,
        entregas: 0,
        total_frete_repassado: 0,
        total_adicional: 0,
        total_comissao: 0,
      });
    }

    // Nomes de todo mundo que aparece nas comissões do período, mesmo quem não está mais
    // afiliado hoje — pro detalhamento continuar legível mesmo pra motoboy já removido.
    const motoboyIdsComissao = [...new Set<number>((comissoes ?? []).map((c: any) => c.motoboy_id))];
    const idsFaltantes = motoboyIdsComissao.filter((id) => !porMotoboy.has(id));
    const { data: motoboysExtras } = idsFaltantes.length
      ? await this.supabase.client.from('motoboys').select('id, name').in('id', idsFaltantes)
      : { data: [] as any[] };
    const nomeMotoboy = new Map<number, string>([
      ...[...porMotoboy.values()].map((r: any) => [r.motoboy_id, r.nome] as [number, string]),
      ...(motoboysExtras ?? []).map((m: any) => [m.id, m.name] as [number, string]),
    ]);

    for (const c of (comissoes ?? []) as any[]) {
      const row = porMotoboy.get(c.motoboy_id);
      if (!row) continue;
      row.entregas += 1;
      row.total_frete_repassado += c.frete_repassado ?? 0;
      row.total_comissao += c.comissao_valor ?? 0;
      row.total_adicional += (c.comissao_valor ?? 0) - (c.frete_repassado ?? 0);
    }

    const { data: repasses } = await this.supabase.client
      .from('motoboy_repasses')
      .select('id, motoboy_id, valor_comissao, pago_em')
      .eq('restaurant_id', restaurantId)
      .eq('periodo_de', de)
      .eq('periodo_ate', ate);
    const repassePorMotoboy = new Map<number, any>((repasses ?? []).map((r: any) => [r.motoboy_id, r]));
    for (const row of porMotoboy.values()) {
      row.repasse = repassePorMotoboy.get(row.motoboy_id) ?? null;
    }

    const entregas = (comissoes ?? [])
      .map((c: any) => ({
        id: c.id,
        pedido_id: c.pedido_id,
        motoboy_id: c.motoboy_id,
        motoboy_nome: nomeMotoboy.get(c.motoboy_id) ?? '—',
        data: c.criado_em,
        tipo: c.tipo,
        distancia_km: c.distancia_km,
        frete_repassado: c.frete_repassado ?? 0,
        adicional: (c.comissao_valor ?? 0) - (c.frete_repassado ?? 0),
        comissao_valor: c.comissao_valor ?? 0,
      }))
      .sort((a: any, b: any) => new Date(a.data).getTime() - new Date(b.data).getTime());

    return { motoboys: Array.from(porMotoboy.values()), entregas };
  }

  // Espelha registrarRepasseGarcom — sem valor_gorjeta (motoboy não recebe gorjeta).
  async registrarRepasseMotoboy(
    restaurantId: number,
    motoboyId: number,
    body: { de: string; ate: string; valor_comissao: number; valor_dinheiro?: number; valor_pix?: number },
  ) {
    const { data: afiliacao } = await this.supabase.client
      .from('motoboy_estabelecimentos')
      .select('motoboy_id, motoboys(id, name)')
      .eq('motoboy_id', motoboyId)
      .eq('restaurant_id', restaurantId)
      .eq('status', 'aceito')
      .maybeSingle();
    if (!afiliacao) throw new NotFoundException('Motoboy não encontrado neste restaurante');
    const motoboy = (afiliacao as any).motoboys;

    const total = Number(body.valor_comissao ?? 0);
    const valorDinheiro = Number(body.valor_dinheiro ?? 0);
    const valorPix = Number(body.valor_pix ?? 0);
    if (Math.abs(valorDinheiro + valorPix - total) > 0.01) {
      throw new BadRequestException('Soma dos valores por forma de pagamento não bate com o total a repassar');
    }

    let saidaCaixaId: number | null = null;
    let saidaCriadoEm: string | null = null;
    if (valorDinheiro > 0) {
      const saida = await this.adicionarSaida(restaurantId, {
        descricao: `Repasse comissão - ${motoboy?.name ?? 'Motoboy'}`,
        valor: valorDinheiro,
        meio: 'dinheiro',
      });
      saidaCaixaId = saida.caixa_id;
      saidaCriadoEm = saida.criado_em;
    }

    const { data, error } = await this.supabase.client
      .from('motoboy_repasses')
      .insert({
        restaurant_id: restaurantId,
        motoboy_id: motoboyId,
        periodo_de: body.de,
        periodo_ate: body.ate,
        valor_comissao: total,
        valor_dinheiro: valorDinheiro,
        valor_pix: valorPix,
        caixa_id: saidaCaixaId,
        saida_criado_em: saidaCriadoEm,
      })
      .select('id, valor_comissao, valor_dinheiro, valor_pix, pago_em')
      .single();

    if (error) {
      if (saidaCaixaId && saidaCriadoEm) {
        await this.removerSaidaPorCriadoEm(restaurantId, saidaCaixaId, saidaCriadoEm).catch(() => {});
      }
      if (error.code === '23505') throw new ConflictException('Esse período já foi marcado como pago pra esse motoboy.');
      throw error;
    }

    // Aproveita as colunas status/pago_em de motoboy_comissoes (existem desde a criação da
    // tabela mas nunca tinham sido usadas) pra marcar as entregas do período como pagas.
    // Best-effort: o registro acima em motoboy_repasses já é a fonte da verdade do repasse,
    // isso é só bookkeeping extra pro app do motoboy conseguir mostrar pago x pendente.
    try {
      await this.supabase.client
        .from('motoboy_comissoes')
        .update({ status: 'pago', pago_em: new Date().toISOString() })
        .eq('motoboy_id', motoboyId)
        .eq('restaurant_id', restaurantId)
        .gte('criado_em', body.de)
        .lte('criado_em', body.ate);
    } catch {}

    return data;
  }

  // Espelha estornarRepasseGarcom.
  async estornarRepasseMotoboy(restaurantId: number, repasseId: number) {
    const { data: repasse, error: erroSelect } = await this.supabase.client
      .from('motoboy_repasses')
      .select('id, motoboy_id, periodo_de, periodo_ate, valor_dinheiro, caixa_id, saida_criado_em')
      .eq('id', repasseId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (erroSelect) throw erroSelect;
    if (!repasse) throw new NotFoundException('Repasse não encontrado');

    if (repasse.valor_dinheiro > 0 && repasse.caixa_id && repasse.saida_criado_em) {
      await this.removerSaidaPorCriadoEm(restaurantId, repasse.caixa_id, repasse.saida_criado_em);
    }

    const { error } = await this.supabase.client.from('motoboy_repasses').delete().eq('id', repasseId);
    if (error) throw error;

    try {
      await this.supabase.client
        .from('motoboy_comissoes')
        .update({ status: 'pendente', pago_em: null })
        .eq('motoboy_id', repasse.motoboy_id)
        .eq('restaurant_id', restaurantId)
        .gte('criado_em', repasse.periodo_de)
        .lte('criado_em', repasse.periodo_ate);
    } catch {}

    return { ok: true };
  }

  // Relatório Produtos: lista/sem-estoque/ativos-bloqueados são estado atual (não filtrados
  // por período); vendas (quantidade/receita por produto) são recortadas pelo período de/ate.
  async getRelatorioProdutos(restaurantId: number, de: string, ate: string) {
    const { data: produtosData } = await this.supabase.client
      .from('products')
      .select('id, name, price, preco_custo, is_active, quantidade_estoque, quantidade_minima, category_id, categories!products_category_id_fkey(name)')
      .eq('restaurant_id', restaurantId)
      .order('name');

    const produtos = (produtosData ?? []).map((p: any) => ({ ...p, category_name: p.categories?.name ?? 'Outros' }));

    const { data: orders } = await this.supabase.client
      .from('orders')
      .select('id')
      .eq('restaurant_id', restaurantId)
      .gte('created_at', de)
      .lte('created_at', ate)
      .in('status', this.STATUS_VENDA_FINALIZADA);

    const orderIds = (orders ?? []).map((o: any) => o.id);
    const vendasPorProduto = new Map<number, { quantidade: number; receita: number }>();
    if (orderIds.length) {
      const { data: items } = await this.supabase.client
        .from('order_items')
        .select('product_id, quantity, unit_price')
        .in('order_id', orderIds);
      for (const i of (items ?? []) as any[]) {
        if (!vendasPorProduto.has(i.product_id)) vendasPorProduto.set(i.product_id, { quantidade: 0, receita: 0 });
        const row = vendasPorProduto.get(i.product_id)!;
        row.quantidade += i.quantity ?? 0;
        row.receita += (i.quantity ?? 0) * (i.unit_price ?? 0);
      }
    }

    const vendas = produtos
      .map((p: any) => {
        const quantidade_vendida = vendasPorProduto.get(p.id)?.quantidade ?? 0;
        const receita = vendasPorProduto.get(p.id)?.receita ?? 0;
        const custo_total = quantidade_vendida * (p.preco_custo ?? 0);
        return {
          product_id: p.id,
          name: p.name,
          quantidade_vendida,
          receita,
          custo_total,
          lucro: receita - custo_total,
        };
      })
      .sort((a: any, b: any) => b.receita - a.receita);

    const lucro_total = vendas.reduce((acc: number, v: any) => acc + v.lucro, 0);
    const receita_total = vendas.reduce((acc: number, v: any) => acc + v.receita, 0);

    return {
      produtos,
      sem_estoque: produtos.filter((p: any) => (p.quantidade_estoque ?? 0) <= 0),
      reposicao: produtos.filter((p: any) => (p.quantidade_estoque ?? 0) <= (p.quantidade_minima ?? 0)),
      sem_giro: vendas.filter((v: any) => v.quantidade_vendida === 0),
      ativos: produtos.filter((p: any) => p.is_active),
      bloqueados: produtos.filter((p: any) => !p.is_active),
      vendas,
      lucro_total,
      receita_total,
    };
  }

  // Relatório Custo e Lucro: resumo enxuto por período — valor vendido, custo de
  // produto (CMV), comissão de garçom (valor real lançado), descontos, despesas
  // fixas e impostos (% do valor vendido, configurados em restaurants), fechando
  // em lucro líquido.
  async getRelatorioCustoLucro(restaurantId: number, de: string, ate: string) {
    const { data: restaurant } = await this.supabase.client
      .from('restaurants')
      .select('despesas_fixas_pct, impostos_pct')
      .eq('id', restaurantId)
      .single();

    const { data: orders } = await this.supabase.client
      .from('orders')
      .select('id, total, desconto_valor')
      .eq('restaurant_id', restaurantId)
      .gte('created_at', de)
      .lte('created_at', ate)
      .in('status', this.STATUS_VENDA_FINALIZADA);

    const valor_vendido = (orders ?? []).reduce((s: number, o: any) => s + (o.total ?? 0), 0);
    const descontos = (orders ?? []).reduce((s: number, o: any) => s + (o.desconto_valor ?? 0), 0);

    const orderIds = (orders ?? []).map((o: any) => o.id);
    const { data: items } = orderIds.length
      ? await this.supabase.client
          .from('order_items')
          .select('product_id, quantity')
          .in('order_id', orderIds)
      : { data: [] as any[] };

    const { data: produtosCusto } = await this.supabase.client
      .from('products')
      .select('id, preco_custo')
      .eq('restaurant_id', restaurantId);
    const custoPorProduto = new Map<number, number>((produtosCusto ?? []).map((p: any) => [p.id, p.preco_custo ?? 0]));

    const custo_produto = (items ?? []).reduce(
      (s: number, i: any) => s + (i.quantity ?? 0) * (custoPorProduto.get(i.product_id) ?? 0),
      0,
    );

    const { data: comissoes } = orderIds.length
      ? await this.supabase.client
          .from('garcom_comissoes_lancamentos')
          .select('valor_calculado')
          .in('order_id', orderIds)
      : { data: [] as any[] };
    const comissao_garcom = (comissoes ?? []).reduce((s: number, c: any) => s + (c.valor_calculado ?? 0), 0);

    const despesas_fixas = (valor_vendido * (restaurant?.despesas_fixas_pct ?? 0)) / 100;
    const impostos = (valor_vendido * (restaurant?.impostos_pct ?? 0)) / 100;

    const lucro_liquido = valor_vendido - custo_produto - comissao_garcom - descontos - despesas_fixas - impostos;

    return {
      valor_vendido,
      custo_produto,
      comissao_garcom,
      descontos,
      despesas_fixas,
      impostos,
      lucro_liquido,
      despesas_fixas_pct: restaurant?.despesas_fixas_pct ?? 0,
      impostos_pct: restaurant?.impostos_pct ?? 0,
    };
  }

  async buscarPedidoDoRestaurante(restaurantId: number, pedidoId: number) {
    const resultado = await this.pedidos.buscarBruto(pedidoId);
    if (resultado.pedido.restaurant_id !== restaurantId) {
      throw new NotFoundException('Pedido não encontrado neste restaurante');
    }

    if (resultado.itens.length > 0) {
      const prodIds = resultado.itens.map((i: any) => i.product_id);
      const { data: produtos } = await this.supabase.client
        .from('products')
        .select('id, name')
        .in('id', prodIds);
      const prodMap = Object.fromEntries((produtos ?? []).map((p: any) => [p.id, p.name]));
      resultado.itens = resultado.itens.map((i: any) => ({
        ...i,
        product_name: prodMap[i.product_id] ?? `Produto #${i.product_id}`,
      }));
    }

    if ((resultado.pedido as any).canal !== 'presencial') {
      const pracas = await this.pracasPorPedido([pedidoId]);
      (resultado as any).pracas = pracas[pedidoId] ?? [];
    }

    return resultado;
  }
}
