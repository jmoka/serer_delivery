import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { SupabaseService } from '../supabase/supabase.service';
import { EstoqueService } from '../estoque/estoque.service';
import { CombosService, ItemExpandido } from '../combos/combos.service';
import { GarcomTurnoService } from './garcom-turno.service';
import { precoVenda } from '../common/preco.util';
import { aplicarEspacoCorte, aplicarEspacoInicio } from './espaco-corte.util';
import { WhatsappClient } from '../whatsapp/whatsapp.client';

export interface AbrirComandaBody {
  mesa_id?: number;
  cliente_nome: string;
  cliente_telefone: string;
}

export interface ItemComandaBody {
  product_id?: number;
  combo_id?: number;
  quantity: number;
  observacao?: string;
  // Item já foi feito/servido — só está sendo registrado na comanda, não deve
  // gerar ticket de preparo. Nasce em status 'sem_preparo' em vez de 'pendente'.
  nao_enviar_cozinha?: boolean;
  // Cortesia (brinde, não cobra do cliente) — campo só existe no tipo compartilhado
  // por conveniência de DTO; SalaoService (garçom) nunca lê, só SalaoPdvService
  // (estabelecimento) honra isso. Garçom não marca cortesia mesmo que mande true.
  cortesia?: boolean;
}

@Injectable()
export class SalaoService {
  private readonly logger = new Logger(SalaoService.name);

  constructor(
    private supabase: SupabaseService,
    private estoque: EstoqueService,
    private combosService: CombosService,
    private garcomTurno: GarcomTurnoService,
    private config: ConfigService,
  ) {}

  // Últimos 8 dígitos bastam pra casar apesar de variação de formato (com/sem
  // DDI, com/sem 9º dígito) — evita exigir telefone digitado igual byte a byte.
  private normalizarTelefone(tel: string): string {
    return (tel || '').replace(/\D/g, '');
  }

  // Busca cliente já vinculado a este restaurante pelo telefone — usada tanto na
  // digitação (autocomplete no app do garçom) quanto pra resolver o customer_id
  // ao abrir a comanda, unificando o cadastro do balcão/comanda com o do delivery.
  async buscarClientePorTelefone(restaurantId: number, telefone: string) {
    const digitos = this.normalizarTelefone(telefone);
    if (digitos.length < 8) return null;
    const sufixo = digitos.slice(-8);

    const { data: crRows } = await this.supabase.client
      .from('customer_restaurants')
      .select('customer_id')
      .eq('restaurant_id', restaurantId);
    const ids = (crRows ?? []).map((r) => r.customer_id);
    if (!ids.length) return null;

    const { data: candidatos } = await this.supabase.client
      .from('customers')
      .select('id, name, phone_e164')
      .in('id', ids)
      .not('phone_e164', 'is', null)
      .ilike('phone_e164', `%${sufixo}%`);

    const match = (candidatos ?? []).find((c) => this.normalizarTelefone(c.phone_e164).endsWith(sufixo));
    return match ? { id: match.id, name: match.name } : null;
  }

  // Resolve o customer_id da comanda: reaproveita cliente já cadastrado (delivery
  // ou comanda anterior) pelo telefone, ou cria um novo com nome/telefone que o
  // garçom já é obrigado a digitar — sem passo extra pra ele.
  // Público — também usado por SalaoPdvService (lado do estabelecimento: abrir
  // comanda/mesa direto e editar cliente da venda balcão) pra unificar o mesmo
  // cadastro de cliente independente de quem abriu a venda.
  async resolverOuCriarClienteComanda(restaurantId: number, nome: string, telefone: string): Promise<number | null> {
    const existente = await this.buscarClientePorTelefone(restaurantId, telefone);
    if (existente) {
      this.dispararBoasVindasRetorno(restaurantId, existente.id, nome, telefone).catch(() => {});
      return existente.id;
    }

    const digitos = this.normalizarTelefone(telefone);
    if (digitos.length < 8) return null;

    const { data: novoCliente, error } = await this.supabase.client
      .from('customers')
      .insert({ name: nome, phone_e164: telefone })
      .select('id')
      .single();
    if (error || !novoCliente) return null;

    await this.supabase.client
      .from('customer_restaurants')
      .insert({ customer_id: novoCliente.id, restaurant_id: restaurantId })
      .throwOnError();

    this.dispararBoasVindas(restaurantId, nome, telefone).catch(() => {});

    return novoCliente.id;
  }

  // Troca os placeholders comuns de mensagem (nome, restaurante, link do cardápio
  // digital, redes sociais) — compartilhado entre boas-vindas de cliente novo e
  // de cliente que voltou, mesmo catálogo de variáveis nos dois textos.
  private montarMensagem(
    template: string,
    nome: string,
    restaurante: { name: string | null; slug: string | null; instagram_url: string | null; facebook_url: string | null; tiktok_url: string | null },
  ): string {
    const frontendUrl = (this.config.get<string>('FRONTEND_URL') || 'https://pediuvai.com.br').replace(/\/$/, '');
    const linkCardapio = restaurante.slug ? `${frontendUrl}/cardapio/${restaurante.slug}` : '';
    return template
      .replaceAll('{{nome}}', nome)
      .replaceAll('{{restaurante}}', restaurante.name ?? '')
      .replaceAll('{{link_cardapio}}', linkCardapio)
      .replaceAll('{{instagram}}', restaurante.instagram_url ?? '')
      .replaceAll('{{facebook}}', restaurante.facebook_url ?? '')
      .replaceAll('{{tiktok}}', restaurante.tiktok_url ?? '');
  }

  // Reusa a mesma conexão WhatsApp (Evolution) já vinculada pelo Assistente IA em
  // Configurações > Assistente — uma única conexão por restaurante serve tanto o
  // atendimento quanto estas notificações, sem precisar de n8n externo.
  private async enviarWhatsapp(restaurantId: number, telefone: string, mensagem: string): Promise<void> {
    const evolutionUrl = this.config.get<string>('EVOLUTION_URL');
    const evolutionKey = this.config.get<string>('EVOLUTION_KEY');
    if (!evolutionUrl || !evolutionKey) return;

    const { data: assistente } = await this.supabase.client
      .from('assistentes_estabelecimento')
      .select('whatsapp_evolution_instance, ativo_whatsapp')
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!assistente?.ativo_whatsapp || !assistente?.whatsapp_evolution_instance) return;

    const telefoneDigitos = telefone.replace(/\D/g, '');
    await new WhatsappClient(evolutionUrl, evolutionKey, assistente.whatsapp_evolution_instance)
      .sendText(telefoneDigitos, mensagem)
      .catch((e: any) => this.logger.warn(`Falha ao disparar WhatsApp (restaurante ${restaurantId}): ${e.message}`));
  }

  // Efeito colateral best-effort — nunca atrasa/derruba a abertura da comanda.
  // Dono liga/desliga e edita o texto em Configurações > Garçom
  // (boas_vindas_cliente_novo_ativo/mensagem_...).
  private async dispararBoasVindas(restaurantId: number, nome: string, telefone: string): Promise<void> {
    const { data: restaurante } = await this.supabase.client
      .from('restaurants')
      .select('name, slug, instagram_url, facebook_url, tiktok_url, boas_vindas_cliente_novo_ativo, mensagem_boas_vindas_cliente_novo')
      .eq('id', restaurantId)
      .maybeSingle();
    if (!restaurante?.boas_vindas_cliente_novo_ativo || !restaurante?.mensagem_boas_vindas_cliente_novo) return;

    const mensagem = this.montarMensagem(restaurante.mensagem_boas_vindas_cliente_novo, nome, restaurante);
    await this.enviarWhatsapp(restaurantId, telefone, mensagem);
  }

  // Igual dispararBoasVindas, mas pra cliente JÁ cadastrado que abriu comanda de
  // novo — no máximo 1x por dia por cliente (ver migration
  // 20261229000005_restaurants_boas_vindas_cliente_retorno): se ele já teve
  // alguma comanda hoje neste restaurante, não manda de novo.
  private async dispararBoasVindasRetorno(restaurantId: number, customerId: number, nome: string, telefone: string): Promise<void> {
    const { data: restaurante } = await this.supabase.client
      .from('restaurants')
      .select('name, slug, instagram_url, facebook_url, tiktok_url, boas_vindas_cliente_retorno_ativo, mensagem_boas_vindas_cliente_retorno')
      .eq('id', restaurantId)
      .maybeSingle();
    if (!restaurante?.boas_vindas_cliente_retorno_ativo || !restaurante?.mensagem_boas_vindas_cliente_retorno) return;

    const inicioDoDia = new Date();
    inicioDoDia.setHours(0, 0, 0, 0);
    const { count } = await this.supabase.client
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', restaurantId)
      .eq('canal', 'presencial')
      .eq('customer_id', customerId)
      .gte('created_at', inicioDoDia.toISOString());
    if ((count ?? 0) > 0) return;

    const mensagem = this.montarMensagem(restaurante.mensagem_boas_vindas_cliente_retorno, nome, restaurante);
    await this.enviarWhatsapp(restaurantId, telefone, mensagem);
  }

  async mesas(restaurantId: number) {
    const { data: mesas, error } = await this.supabase.client
      .from('mesas')
      .select('id, numero, nome, status')
      .eq('restaurant_id', restaurantId)
      .order('numero', { ascending: true });
    if (error) throw error;

    // Precisa saber de quem é a comanda em cada mesa ocupada — o garçom só pode
    // clicar/entrar se a comanda for dele (ver garcom-portal, grid de mesas).
    const { data: comandas } = await this.supabase.client
      .from('orders')
      .select('id, mesa_id, garcom_id, cliente_mesa_nome, total, garcons(nome), aberto_por_nome, conferencia_solicitada_em, conferencia_vista_garcom_em')
      .eq('restaurant_id', restaurantId)
      .eq('canal', 'presencial')
      .in('status', ['aberta', 'fechada_garcom'])
      .not('mesa_id', 'is', null);

    const comandaPorMesa = new Map((comandas ?? []).map((c: any) => [c.mesa_id, c]));

    return (mesas ?? []).map((m: any) => ({ ...m, comanda: comandaPorMesa.get(m.id) ?? null }));
  }

  // Acompanhamento público via QR (ideia 13) — sem auth, só o essencial pro cliente da mesa.
  async acompanharPorToken(token: string) {
    const { data: comanda } = await this.supabase.client
      .from('orders')
      .select('id, restaurant_id, status, numero_comanda, desconto_valor, acrescimo_valor, gorjeta_valor, conferencia_solicitada_em, mesas(numero, nome), restaurants(name, gorjeta_percentual)')
      .eq('tracking_token', token)
      .eq('canal', 'presencial')
      .maybeSingle();
    if (!comanda) throw new NotFoundException('Comanda não encontrada');

    const { data: itens } = await this.supabase.client
      .from('order_items')
      .select('id, quantity, unit_price, status, enviado_em, preparando_em, products(name)')
      .eq('order_id', comanda.id)
      .order('id', { ascending: true });

    // Mesma fila e mesmas médias que o garçom vê — o cliente não precisa perguntar
    // "quantos faltam antes do meu" ou "quanto tempo em média demora".
    const fila = await this.filaCozinha((comanda as any).restaurant_id);
    const aguardandoIds = fila.itens.filter((i) => i.status === 'enviado').map((i) => i.item_id);
    const preparandoIds = fila.itens.filter((i) => i.status === 'preparando').map((i) => i.item_id);

    // Conta pra conferência visual — mesmos números que o caixa usa pra fechar (ver
    // saldoDevedor), o cliente confere sem precisar perguntar "quanto já deu".
    const saldo = await this.saldoDevedor(comanda.id);
    const percentualGorjeta = (comanda as any).restaurants?.gorjeta_percentual ?? 0;

    const { data: pagamentos } = await this.supabase.client
      .from('comanda_pagamentos')
      .select('valor, forma_pagamento, criado_em, taxa_cartao_valor')
      .eq('order_id', comanda.id)
      .order('criado_em', { ascending: true });
    const taxaCartaoTotal = (pagamentos ?? []).reduce((acc: number, p: any) => acc + (p.taxa_cartao_valor ?? 0), 0);

    // gorjeta_valor só é gravado quando a comanda é paga (garçom/caixa escolhe o valor
    // na hora) — enquanto a comanda ainda está aberta o cliente não vê nenhuma gorjeta
    // no Total/Falta pagar, mesmo o restaurante tendo um percentual sugerido configurado.
    // Estimativa: calcula em cima do percentual pra já aparecer no acompanhamento antes
    // do pagamento; quando pago, usa o valor real cobrado (não recalcula).
    const gorjetaJaDefinida = (comanda as any).gorjeta_valor !== null && (comanda as any).gorjeta_valor !== undefined;
    const gorjetaEstimativa = !gorjetaJaDefinida && comanda.status !== 'paga' && percentualGorjeta > 0;
    let gorjetaValor = (comanda as any).gorjeta_valor ?? 0;
    let totalComGorjeta = saldo.total;
    let saldoComGorjeta = saldo.saldo;
    if (gorjetaEstimativa) {
      const baseCalculo = saldo.subtotal - ((comanda as any).desconto_valor ?? 0) + ((comanda as any).acrescimo_valor ?? 0);
      gorjetaValor = parseFloat(((baseCalculo * percentualGorjeta) / 100).toFixed(2));
      totalComGorjeta = parseFloat((saldo.total + gorjetaValor).toFixed(2));
      saldoComGorjeta = parseFloat((saldo.saldo + gorjetaValor).toFixed(2));
    }

    return {
      restaurante: (comanda as any).restaurants?.name,
      mesa: (comanda as any).mesas ? `Mesa ${(comanda as any).mesas.numero}` : null,
      numero_comanda: (comanda as any).numero_comanda,
      status: comanda.status,
      conferencia_solicitada_em: (comanda as any).conferencia_solicitada_em,
      tempoMedioEsperaSegundos: fila.tempoMedioEsperaSegundos,
      tempoMedioPreparoSegundos: fila.tempoMedioPreparoSegundos,
      tempoMedioGeralSegundos: fila.tempoMedioGeralSegundos,
      subtotal: saldo.subtotal,
      desconto: (comanda as any).desconto_valor ?? 0,
      acrescimo: (comanda as any).acrescimo_valor ?? 0,
      gorjeta_percentual: percentualGorjeta,
      gorjeta: gorjetaValor,
      gorjeta_estimativa: gorjetaEstimativa,
      total: totalComGorjeta,
      total_pago: saldo.total_pago,
      taxa_cartao_total: parseFloat(taxaCartaoTotal.toFixed(2)),
      saldo: saldoComGorjeta,
      pagamentos: (pagamentos ?? []).map((p: any) => ({
        valor: p.valor,
        forma_pagamento: p.forma_pagamento,
        criado_em: p.criado_em,
        taxa_cartao_valor: p.taxa_cartao_valor ?? 0,
      })),
      itens: (itens ?? []).map((i: any) => ({
        quantity: i.quantity,
        unit_price: i.unit_price,
        subtotal: parseFloat((i.quantity * i.unit_price).toFixed(2)),
        status: i.status,
        enviado_em: i.enviado_em,
        preparando_em: i.preparando_em,
        product_name: i.products?.name,
        posicao_fila:
          i.status === 'enviado' ? aguardandoIds.indexOf(i.id) + 1
          : i.status === 'preparando' ? preparandoIds.indexOf(i.id) + 1
          : null,
      })),
    };
  }

  async produtos(restaurantId: number) {
    const { data, error } = await this.supabase.client
      .from('products')
      .select('id, name, price, preco_promo, image_url, category_id, quantidade_estoque, categories!products_category_id_fkey(name)')
      .eq('restaurant_id', restaurantId)
      .eq('is_active', true)
      .gt('quantidade_estoque', 0)
      .order('name', { ascending: true });
    if (error) throw error;
    return (data ?? []).map((p: any) => ({ ...p, category_name: p.categories?.name ?? 'Outros' }));
  }

  // Combo é entidade separada de products (ver CombosService) — lista à parte pro
  // garçom oferecer junto do cardápio normal na comanda. Some da lista se faltar
  // estoque de qualquer produto que o compõe (mesma regra do produto avulso).
  async combos(restaurantId: number) {
    const combos = await this.combosService.listarComDisponibilidade(restaurantId);
    return combos.filter((c) => c.disponivel);
  }

  private async garantirComandaDoGarcom(comandaId: number, garcomId: number) {
    const { data } = await this.supabase.client
      .from('orders')
      .select('id, status, restaurant_id, mesa_id, garcom_id, numero_comanda, cliente_mesa_nome, cliente_mesa_telefone, tracking_token, desconto_valor, acrescimo_valor, gorjeta_valor, sem_gorjeta, mesas(numero, nome, auto_atendimento_token), garcons(nome)')
      .eq('id', comandaId)
      .eq('canal', 'presencial')
      .maybeSingle();
    if (!data) throw new NotFoundException('Comanda não encontrada');
    if (data.garcom_id !== garcomId) throw new ForbiddenException('Comanda não pertence a este garçom');
    return data;
  }

  // Débito/crédito acrescentam a taxa configurada em Config > "Taxa do cartão" — o valor
  // cobrado do cliente aumenta, PIX e dinheiro não são afetados. Compartilhado entre o
  // fechamento do caixa (SalaoPdvService) e o pagamento parcial feito pelo garçom.
  async calcularTaxaCartao(restaurantId: number, valor: number, formaPagamento: string): Promise<number> {
    if (formaPagamento !== 'credit_card' && formaPagamento !== 'debit_card') return 0;
    if (!(valor > 0)) return 0;
    const { data: restaurante } = await this.supabase.client
      .from('restaurants')
      .select('taxa_cartao_percentual')
      .eq('id', restaurantId)
      .maybeSingle();
    const percentual = restaurante?.taxa_cartao_percentual ?? 0;
    return parseFloat(((valor * percentual) / 100).toFixed(2));
  }

  // Saldo devedor considerando pagamentos parciais já registrados (garçom ou caixa).
  // Total = produtos - desconto + acréscimo manual + gorjeta + taxa de cartão já
  // aplicada nos pagamentos feitos — pra "falta pagar" bater com a conta real, não
  // só o valor dos produtos (gorjeta/taxa de cartão eram ignoradas antes).
  async saldoDevedor(comandaId: number) {
    const { data: itens } = await this.supabase.client.from('order_items').select('quantity, unit_price, cortesia').eq('order_id', comandaId);
    const { data: comanda } = await this.supabase.client
      .from('orders')
      .select('desconto_valor, acrescimo_valor, gorjeta_valor')
      .eq('id', comandaId)
      .maybeSingle();
    const { data: pagamentos } = await this.supabase.client.from('comanda_pagamentos').select('valor, taxa_cartao_valor').eq('order_id', comandaId);

    // Item cortesia não entra no que o cliente deve — some do subtotal cobrável.
    const subtotal = (itens ?? []).filter((i: any) => !i.cortesia).reduce((acc: number, i: any) => acc + i.quantity * i.unit_price, 0);
    const totalTaxaCartao = (pagamentos ?? []).reduce((acc: number, p: any) => acc + (p.taxa_cartao_valor ?? 0), 0);
    const totalFinal = subtotal - (comanda?.desconto_valor ?? 0) + (comanda?.acrescimo_valor ?? 0) + (comanda?.gorjeta_valor ?? 0) + totalTaxaCartao;
    // total_pago tem que incluir a taxa de cada pagamento — ela já foi cobrada do
    // cliente junto com o valor base. Somar só p.valor (sem a taxa) fazia o saldo
    // devedor contar a taxa já paga como se ainda estivesse em aberto, cobrando ela
    // de novo no fechamento.
    const totalPago = (pagamentos ?? []).reduce((acc: number, p: any) => acc + p.valor + (p.taxa_cartao_valor ?? 0), 0);

    return {
      subtotal: parseFloat(subtotal.toFixed(2)),
      total: parseFloat(totalFinal.toFixed(2)),
      total_pago: parseFloat(totalPago.toFixed(2)),
      saldo: parseFloat((totalFinal - totalPago).toFixed(2)),
    };
  }

  // Lança uma saída automática no caixa aberto do restaurante — usado pra registrar troco
  // dado e gorjeta paga em dinheiro, sem o caixa precisar lançar isso manualmente depois.
  // `meio` default 'dinheiro' — troco devolvido via Pix (ver `troco_via_pix`) lança aqui
  // com meio 'pix' pra não entrar na conta de espécie física (ver `saldoEspecieDisponivel`).
  async registrarSaidaCaixa(restaurantId: number, descricao: string, valor: number, tipo: 'troco' | 'troco_pix' | 'gorjeta' | 'estorno_pagamento', meio: 'dinheiro' | 'pix' = 'dinheiro') {
    if (!(valor > 0)) return;
    const { data: caixa } = await this.supabase.client
      .from('caixas')
      .select('id, saidas')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'aberto')
      .maybeSingle();
    if (!caixa) return; // sem caixa aberto: melhor não travar o pagamento por isso

    const saidas = (caixa.saidas ?? []) as any[];
    const nova = { descricao, valor, meio, tipo, criado_em: new Date().toISOString() };
    await this.supabase.client.from('caixas').update({ saidas: [...saidas, nova] }).eq('id', caixa.id);
  }

  // Lança uma entrada automática no caixa aberto — usado pra registrar o dinheiro que o
  // cliente entregou de fato numa venda em espécie (não o valor da venda, o valor recebido).
  async registrarEntradaCaixa(restaurantId: number, descricao: string, valor: number, tipo: string, meio: 'dinheiro' | 'pix' = 'dinheiro') {
    if (!(valor > 0)) return;
    const { data: caixa } = await this.supabase.client
      .from('caixas')
      .select('id, entradas')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'aberto')
      .maybeSingle();
    if (!caixa) return;

    const entradas = (caixa.entradas ?? []) as any[];
    const nova = { descricao, valor, meio, tipo, criado_em: new Date().toISOString() };
    await this.supabase.client.from('caixas').update({ entradas: [...entradas, nova] }).eq('id', caixa.id);
  }

  // Deletar (ou trocar a forma de) um pagamento em dinheiro já lançado não desfazia
  // sozinho o que aconteceu no caixa físico: nem a entrada (valor_recebido — ver
  // registrarEntradaCaixa) nem a saída de troco que ela gerou (ver registrarSaidaCaixa).
  // Corrigir um valor errado sem estornar os dois deixava dinheiro fantasma — e faltando
  // o troco de volta, o saldo ficava errado pro lado contrário (faltando dinheiro).
  async estornarPagamentoEmDinheiro(
    restaurantId: number,
    identificador: string,
    pagamento: { forma_pagamento: string; valor: number; valor_recebido?: number | null; troco?: number | null; troco_via_pix?: boolean | null },
  ) {
    if (pagamento.forma_pagamento !== 'cash') return;
    const valorCreditado = pagamento.valor_recebido ?? pagamento.valor;
    await this.registrarSaidaCaixa(restaurantId, `Estorno pagamento removido - ${identificador}`, valorCreditado, 'estorno_pagamento');
    if ((pagamento.troco ?? 0) > 0) {
      // Troco devolvido via Pix nunca saiu da espécie física — o estorno credita de volta
      // no mesmo meio que saiu, senão "inventa" dinheiro que nunca existiu no caixa físico.
      const meio = pagamento.troco_via_pix ? 'pix' : 'dinheiro';
      await this.registrarEntradaCaixa(restaurantId, `Estorno troco (pagamento removido) - ${identificador}`, pagamento.troco as number, 'estorno_troco', meio);
    }
  }

  // Comanda cancelada/excluída não pode deixar pra trás nenhum pagamento em dinheiro já
  // lançado no caixa físico — senão o dinheiro de uma venda que não existe mais continua
  // contando (mesmo problema do estorno individual, só que a comanda inteira some).
  async estornarPagamentosDaComanda(restaurantId: number, comandaId: number, identificador: string) {
    const { data: pagamentos } = await this.supabase.client
      .from('comanda_pagamentos')
      .select('forma_pagamento, valor, valor_recebido, troco, troco_via_pix')
      .eq('order_id', comandaId);
    for (const pagamento of (pagamentos ?? []) as any[]) {
      await this.estornarPagamentoEmDinheiro(restaurantId, identificador, pagamento);
    }
  }

  // Espécie disponível agora no caixa aberto — soma direto do ledger (fundo + entradas em
  // dinheiro − saídas em dinheiro), sem precisar reconsultar pedidos. Usado pra bloquear
  // troco ou sangria sem fundo suficiente.
  async saldoEspecieDisponivel(restaurantId: number): Promise<number> {
    const { data: caixa } = await this.supabase.client
      .from('caixas')
      .select('valor_inicial, entradas, saidas')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'aberto')
      .maybeSingle();
    if (!caixa) return 0;
    const emDinheiro = (arr: any[]) => ((arr ?? []) as any[])
      .filter((x) => !x.meio || x.meio === 'dinheiro')
      .reduce((s: number, x: any) => s + (x.valor ?? 0), 0);
    const saldo = (caixa.valor_inicial ?? 0) + emDinheiro(caixa.entradas) - emDinheiro(caixa.saidas);
    return parseFloat(saldo.toFixed(2));
  }

  // Garante que um pagamento (novo ou em edição) nunca ultrapasse o que a comanda ainda
  // deve — sem isso, um erro de digitação (ex: 240000 em vez de 24,00) vira sobra de caixa
  // sem ninguém perceber, porque o fechamento (fecharComanda) só barra saldo > 0 (falta
  // pagar), nunca saldo bem negativo (pago a mais). `valorAnteriorExcluido` soma de volta
  // ao limite numa edição — o valor antigo sai do saldo, o novo entra, não dá pra comparar
  // o novo valor contra o saldo já calculado sem o antigo. `gorjetaEstimadaIncluida` soma a
  // gorjeta que a tela já está mostrando dentro do valor total a cobrar (ver "Total geral"
  // no modal) — sem isso, um pagamento que cobre produtos + gorjeta sugerida numa tacada só
  // era barrado achando que só o saldo dos produtos era o teto (bug real: comanda de R$34 +
  // R$3,40 de gorjeta sugerida, garçom tentou cobrar R$38 e levou "maior que R$34,00").
  async validarValorPagamento(comandaId: number, valor: number, valorAnteriorExcluido = 0, gorjetaEstimadaIncluida = 0) {
    const { saldo } = await this.saldoDevedor(comandaId);
    const limite = saldo + valorAnteriorExcluido + Math.max(gorjetaEstimadaIncluida, 0);
    if (valor > limite + 0.01) {
      throw new BadRequestException(
        `Valor informado (R$ ${valor.toFixed(2)}) é maior que o saldo devedor da comanda (R$ ${limite.toFixed(2)}). Confira o valor digitado.`,
      );
    }
  }

  // Registra um pagamento parcial — não fecha a comanda sozinho, só abate do saldo devedor.
  // Chamado tanto pelo garçom (informar forma de pagamento) quanto pelo caixa (conferência).
  // Em dinheiro, valorRecebido é o que o cliente entregou — troco é calculado e vira saída
  // automática no caixa (ver registrarSaidaCaixa).
  async registrarPagamento(
    comandaId: number,
    origem: 'garcom' | 'estabelecimento',
    valor: number,
    formaPagamento: string,
    restaurantId: number,
    valorRecebido?: number,
    identificador?: string,
    taxaCartaoValor?: number,
    trocoViaPix = false,
    gorjetaEstimadaIncluida = 0,
    trocoDoGarcom = false,
    taxaCartaoNaoPaga = false,
  ) {
    if (!valor || valor <= 0) throw new BadRequestException('Valor precisa ser maior que zero');
    if (!formaPagamento) throw new BadRequestException('Informe a forma de pagamento');
    await this.validarValorPagamento(comandaId, valor, 0, gorjetaEstimadaIncluida);

    let troco: number | null = null;
    if (formaPagamento === 'cash' && valorRecebido !== undefined) {
      if (valorRecebido < valor) throw new BadRequestException('Valor recebido não pode ser menor que o valor a pagar');
      troco = parseFloat((valorRecebido - valor).toFixed(2));
      // Troco via Pix não sai da espécie física do caixa — não precisa checar fundo. Troco
      // que fica com o garçom (vira gorjeta) também não — é dinheiro que já estava na mão
      // dele, não volta pro caixa físico do estabelecimento nem precisa de fundo reservado.
      if (troco > 0 && !trocoViaPix && !trocoDoGarcom) {
        const saldoEspecie = await this.saldoEspecieDisponivel(restaurantId);
        if (saldoEspecie < troco) {
          throw new BadRequestException(
            `Caixa não tem troco suficiente em espécie (disponível: R$ ${saldoEspecie.toFixed(2)}, necessário: R$ ${troco.toFixed(2)}). Registre uma Adição no caixa antes de finalizar esse pagamento, ou marque "Troco via Pix".`,
          );
        }
      }
    }

    // Taxa de cartão não cobrada do cliente: a maquininha desconta de qualquer jeito, então
    // vira prejuízo do estabelecimento (taxa_cartao_prejuizo), não taxa cobrada do cliente
    // (taxa_cartao_valor fica null — não infla o saldo devedor da comanda, senão o cliente
    // ficaria devendo uma taxa que nunca foi avisado).
    const taxaViraPrejuizo = taxaCartaoNaoPaga && (formaPagamento === 'credit_card' || formaPagamento === 'debit_card');
    const { error } = await this.supabase.client
      .from('comanda_pagamentos')
      .insert({
        order_id: comandaId, valor, forma_pagamento: formaPagamento, origem,
        valor_recebido: valorRecebido ?? null, troco,
        taxa_cartao_valor: taxaViraPrejuizo ? null : (taxaCartaoValor || null),
        taxa_cartao_prejuizo: taxaViraPrejuizo ? (taxaCartaoValor || null) : null,
        troco_via_pix: !!(troco && troco > 0 && trocoViaPix),
        troco_e_gorjeta: !!(troco && troco > 0 && trocoDoGarcom),
      });
    if (error) throw error;

    if (formaPagamento === 'cash' && valorRecebido !== undefined) {
      await this.registrarEntradaCaixa(restaurantId, `Venda em dinheiro${identificador ? ` - ${identificador}` : ''}`, valorRecebido, 'venda_dinheiro');
      if (troco && troco > 0) {
        if (trocoDoGarcom) {
          // Ainda sai do caixa físico (o garçom leva o dinheiro), só que categorizado como
          // gorjeta em vez de devolução ao cliente — ver total_gorjeta em
          // getRelatorioGarcom/resumoTurno, que soma troco_e_gorjeta no repasse do garçom.
          await this.registrarSaidaCaixa(restaurantId, `Gorjeta (troco)${identificador ? ` - ${identificador}` : ''}`, troco, 'gorjeta');
        } else if (trocoViaPix) {
          await this.registrarSaidaCaixa(restaurantId, `Troco via Pix${identificador ? ` - ${identificador}` : ''}`, troco, 'troco_pix', 'pix');
        } else {
          await this.registrarSaidaCaixa(restaurantId, `Troco${identificador ? ` - ${identificador}` : ''}`, troco, 'troco');
        }
      }
    }

    return this.saldoDevedor(comandaId);
  }

  // Permissão default true (opt-out) — preserva o comportamento de quem já usava
  // isso sem restrição antes da permissão existir; dono desativa por garçom se quiser.
  async registrarPagamentoComoGarcom(
    comandaId: number, garcomId: number, valor: number, formaPagamento: string, podePagamentoParcial = true,
    valorRecebido?: number, trocoViaPix = false, gorjetaEstimadaIncluida = 0, trocoDoGarcom = false, taxaCartaoNaoPaga = false,
  ) {
    if (!podePagamentoParcial) throw new ForbiddenException('Você não tem permissão para registrar pagamento parcial');
    const comanda = await this.garantirComandaDoGarcom(comandaId, garcomId);
    if (!['aberta', 'fechada_garcom'].includes(comanda.status)) {
      throw new BadRequestException('Comanda já foi paga ou cancelada');
    }
    const identificador = `Comanda #${comanda.numero_comanda ?? comandaId}`;
    const taxaCartaoValor = await this.calcularTaxaCartao(comanda.restaurant_id, valor, formaPagamento);
    return this.registrarPagamento(
      comandaId, 'garcom', valor, formaPagamento, comanda.restaurant_id, valorRecebido, identificador, taxaCartaoValor,
      trocoViaPix, gorjetaEstimadaIncluida, trocoDoGarcom, taxaCartaoNaoPaga,
    );
  }

  private async buscarPagamentoDoGarcom(comandaId: number, pagamentoId: number) {
    const { data } = await this.supabase.client
      .from('comanda_pagamentos')
      .select('id, origem, forma_pagamento, valor, valor_recebido, troco, troco_via_pix')
      .eq('id', pagamentoId)
      .eq('order_id', comandaId)
      .maybeSingle();
    if (!data) throw new NotFoundException('Pagamento não encontrado');
    // Garçom só edita/remove o que ele mesmo lançou — pagamento do caixa é exclusivo do PDV.
    if (data.origem !== 'garcom') throw new ForbiddenException('Só é possível editar/remover pagamentos lançados por você');
    return data;
  }

  async editarPagamentoComoGarcom(
    comandaId: number, garcomId: number, pagamentoId: number, valor: number, formaPagamento: string, podePagamentoParcial = true,
  ) {
    if (!podePagamentoParcial) throw new ForbiddenException('Você não tem permissão para registrar pagamento parcial');
    const comanda = await this.garantirComandaDoGarcom(comandaId, garcomId);
    if (!['aberta', 'fechada_garcom'].includes(comanda.status)) {
      throw new BadRequestException('Comanda já foi paga ou cancelada');
    }
    if (!valor || valor <= 0) throw new BadRequestException('Valor precisa ser maior que zero');
    if (!formaPagamento) throw new BadRequestException('Informe a forma de pagamento');

    const pagamentoAnterior = await this.buscarPagamentoDoGarcom(comandaId, pagamentoId);
    await this.validarValorPagamento(comandaId, valor, pagamentoAnterior.valor);
    const identificador = `Comanda #${comanda.numero_comanda ?? comandaId}`;
    // Estorna o que foi creditado com o valor/forma antigos antes de aplicar o novo —
    // senão corrigir um valor errado soma os dois no caixa físico.
    await this.estornarPagamentoEmDinheiro(comanda.restaurant_id, identificador, pagamentoAnterior);

    const taxaCartaoValor = await this.calcularTaxaCartao(comanda.restaurant_id, valor, formaPagamento);
    const { error } = await this.supabase.client
      .from('comanda_pagamentos')
      .update({ valor, forma_pagamento: formaPagamento, taxa_cartao_valor: taxaCartaoValor || null })
      .eq('id', pagamentoId);
    if (error) throw error;

    if (formaPagamento === 'cash') {
      await this.registrarEntradaCaixa(comanda.restaurant_id, `Venda em dinheiro (corrigido) - ${identificador}`, valor, 'venda_dinheiro');
    }

    return this.obterComanda(comandaId, garcomId);
  }

  async removerPagamentoComoGarcom(comandaId: number, garcomId: number, pagamentoId: number, podePagamentoParcial = true) {
    if (!podePagamentoParcial) throw new ForbiddenException('Você não tem permissão para registrar pagamento parcial');
    const comanda = await this.garantirComandaDoGarcom(comandaId, garcomId);
    if (!['aberta', 'fechada_garcom'].includes(comanda.status)) {
      throw new BadRequestException('Comanda já foi paga ou cancelada');
    }

    const pagamento = await this.buscarPagamentoDoGarcom(comandaId, pagamentoId);

    const { error } = await this.supabase.client.from('comanda_pagamentos').delete().eq('id', pagamentoId);
    if (error) throw error;

    await this.estornarPagamentoEmDinheiro(comanda.restaurant_id, `Comanda #${comanda.numero_comanda ?? comandaId}`, pagamento);

    return this.obterComanda(comandaId, garcomId);
  }

  private async recalcularTotal(comandaId: number) {
    const { data: itens } = await this.supabase.client
      .from('order_items')
      .select('quantity, unit_price, cortesia')
      .eq('order_id', comandaId);

    // Item cortesia conta no ticket pro cliente ver o que recebeu, mas não entra no
    // total cobrado/caixa — só o estabelecimento marca (ver SalaoPdvService.marcarItemCortesia).
    const total = (itens ?? []).filter((i: any) => !i.cortesia).reduce((acc, i: any) => acc + i.quantity * i.unit_price, 0);
    await this.supabase.client
      .from('orders')
      .update({ total: parseFloat(total.toFixed(2)) })
      .eq('id', comandaId);
  }

  async abrirComanda(garcomId: number, restaurantId: number, body: AbrirComandaBody, caixaAberto?: boolean, salaoModo: 'mesas' | 'comandas' | 'ambos' = 'ambos') {
    if (!caixaAberto) {
      throw new ForbiddenException('Caixa fechado — não é possível abrir mesa/comanda');
    }
    if (salaoModo === 'mesas' && !body.mesa_id) {
      throw new BadRequestException('Este restaurante só trabalha com mesas — selecione uma mesa');
    }
    if (salaoModo === 'comandas' && body.mesa_id) {
      throw new BadRequestException('Este restaurante só trabalha com comandas avulsas — não vincule a uma mesa');
    }
    if (!body.cliente_nome || !body.cliente_telefone) {
      throw new BadRequestException('Nome e telefone do cliente são obrigatórios');
    }

    // Primeira comanda do garçom abre a sessão de trabalho dele automaticamente — sem
    // ação nenhuma do lado dele. Não bloqueia nem interfere na abertura da comanda em si.
    await this.garcomTurno.garantirTurnoAberto(garcomId, restaurantId);

    let mesa: { id: number } | null = null;
    if (body.mesa_id) {
      const { data } = await this.supabase.client
        .from('mesas')
        .select('id, status')
        .eq('id', body.mesa_id)
        .eq('restaurant_id', restaurantId)
        .maybeSingle();
      if (!data) throw new NotFoundException('Mesa não encontrada');
      if (data.status !== 'livre') throw new BadRequestException('Mesa não está livre');
      mesa = data;
    }

    const { data: caixaAtual } = await this.supabase.client
      .from('caixas')
      .select('id')
      .eq('restaurant_id', restaurantId)
      .eq('status', 'aberto')
      .maybeSingle();

    // Numeração sequencial por dia — só pra identificação fácil ("comanda 3"), reinicia
    // a cada dia. Não precisa ser à prova de corrida (volume baixo de comandas simultâneas).
    const inicioDoDia = new Date();
    inicioDoDia.setHours(0, 0, 0, 0);
    const { count } = await this.supabase.client
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', restaurantId)
      .eq('canal', 'presencial')
      .gte('created_at', inicioDoDia.toISOString());
    const numeroComanda = (count ?? 0) + 1;

    const customerId = await this.resolverOuCriarClienteComanda(restaurantId, body.cliente_nome, body.cliente_telefone);

    const { data: comanda, error } = await this.supabase.client
      .from('orders')
      .insert({
        restaurant_id: restaurantId,
        canal: 'presencial',
        status: 'aberta',
        garcom_id: garcomId,
        mesa_id: mesa?.id ?? null,
        customer_id: customerId,
        cliente_mesa_nome: body.cliente_nome,
        cliente_mesa_telefone: body.cliente_telefone,
        total: 0,
        caixa_id: caixaAtual?.id ?? null,
        numero_comanda: numeroComanda,
      })
      .select()
      .single();
    if (error) throw error;

    if (mesa) {
      await this.supabase.client.from('mesas').update({ status: 'ocupada' }).eq('id', mesa.id);
    }

    return comanda;
  }

  // Comandas que o próprio estabelecimento deletou (excluida_em setada só no cancelar()
  // do PDV — exclusão real, não o 'canceled' de "juntar comandas"). Junta com o status
  // da reivindicação (se já tentou) pra aba "Deletadas" do garçom.
  async comandasDeletadas(garcomId: number) {
    const { data: originais, error } = await this.supabase.client
      .from('orders')
      .select('id, mesa_id, numero_comanda, cliente_mesa_nome, total, excluida_em, mesas(numero, nome)')
      .eq('garcom_id', garcomId)
      .eq('canal', 'presencial')
      .not('excluida_em', 'is', null)
      .order('excluida_em', { ascending: false });
    if (error) throw error;
    if (!originais?.length) return [];

    const ids = originais.map((o: any) => o.id);
    const { data: reivindicacoes } = await this.supabase.client
      .from('orders')
      .select('id, reivindicada_de_id, status, decisao_reivindicacao, decisao_reivindicacao_em')
      .in('reivindicada_de_id', ids);
    const porOriginal = new Map((reivindicacoes ?? []).map((r: any) => [r.reivindicada_de_id, r]));

    return originais.map((o: any) => ({ ...o, reivindicacao: porOriginal.get(o.id) ?? null }));
  }

  // Tentativa única: se já existe qualquer comanda com reivindicada_de_id = essa, não
  // deixa tentar de novo — nem depois de recusada.
  async reivindicar(comandaId: number, garcomId: number, restaurantId: number) {
    const { data: original } = await this.supabase.client
      .from('orders')
      .select('id, garcom_id, mesa_id, restaurant_id, customer_id, cliente_mesa_nome, cliente_mesa_telefone, caixa_id, excluida_em')
      .eq('id', comandaId)
      .maybeSingle();
    if (!original) throw new NotFoundException('Comanda não encontrada');
    if (original.garcom_id !== garcomId) throw new ForbiddenException('Comanda não pertence a este garçom');
    if (!original.excluida_em) throw new BadRequestException('Essa comanda não foi deletada pelo estabelecimento');

    const { data: jaReivindicada } = await this.supabase.client
      .from('orders')
      .select('id')
      .eq('reivindicada_de_id', comandaId)
      .maybeSingle();
    if (jaReivindicada) throw new BadRequestException('Essa comanda já teve uma reivindicação — não é possível tentar de novo');

    const { data: itensOriginais } = await this.supabase.client
      .from('order_items')
      .select('product_id, combo_id, quantity, unit_price, observacao, combo_nome, combo_quantidade, cortesia')
      .eq('order_id', comandaId);

    const inicioDoDia = new Date();
    inicioDoDia.setHours(0, 0, 0, 0);
    const { count } = await this.supabase.client
      .from('orders')
      .select('id', { count: 'exact', head: true })
      .eq('restaurant_id', restaurantId)
      .eq('canal', 'presencial')
      .gte('created_at', inicioDoDia.toISOString());
    const numeroComanda = (count ?? 0) + 1;

    const { data: nova, error } = await this.supabase.client
      .from('orders')
      .insert({
        restaurant_id: restaurantId,
        canal: 'presencial',
        status: 'pendente_reivindicacao',
        garcom_id: garcomId,
        mesa_id: original.mesa_id,
        customer_id: original.customer_id,
        cliente_mesa_nome: original.cliente_mesa_nome,
        cliente_mesa_telefone: original.cliente_mesa_telefone,
        total: 0,
        caixa_id: original.caixa_id,
        numero_comanda: numeroComanda,
        reivindicada_de_id: comandaId,
      })
      .select()
      .single();
    if (error) throw error;

    if (itensOriginais?.length) {
      const novosItens = itensOriginais.map((i: any) => ({ ...i, order_id: nova.id, status: 'pendente' }));
      const { error: errItens } = await this.supabase.client.from('order_items').insert(novosItens);
      if (errItens) throw errItens;

      const totalNovo = itensOriginais.filter((i: any) => !i.cortesia).reduce((acc: number, i: any) => acc + i.quantity * i.unit_price, 0);
      await this.supabase.client.from('orders').update({ total: parseFloat(totalNovo.toFixed(2)) }).eq('id', nova.id);
    }

    return nova;
  }

  async minhasComandas(garcomId: number) {
    const CAMPOS = 'id, mesa_id, cliente_mesa_nome, cliente_mesa_telefone, status, total, numero_comanda, created_at, conferencia_solicitada_em, conferencia_vista_garcom_em, ultimo_pedido_cliente_em';
    const { data, error } = await this.supabase.client
      .from('orders')
      .select(CAMPOS)
      .eq('garcom_id', garcomId)
      .eq('canal', 'presencial')
      .in('status', ['aberta', 'fechada_garcom'])
      .order('created_at', { ascending: false });
    if (error) throw error;

    // Comanda já paga mas com item ainda não entregue continua na lista — cliente pode
    // pagar adiantado e só receber o prato depois (ver `pagar`), então o garçom não pode
    // perder de vista o que ainda falta levar só porque o caixa já cobrou.
    const { data: itensPendentes } = await this.supabase.client
      .from('order_items')
      .select(`order_id, orders!inner(${CAMPOS}, garcom_id, canal)`)
      .eq('orders.garcom_id', garcomId)
      .eq('orders.canal', 'presencial')
      .eq('orders.status', 'paga')
      .in('status', ['preparando', 'pronto'])
      .eq('entregue_garcom', false);

    const pagasComPendencia = new Map<number, any>();
    for (const i of (itensPendentes ?? []) as any[]) {
      if (i.orders && !pagasComPendencia.has(i.orders.id)) pagasComPendencia.set(i.orders.id, i.orders);
    }

    return [...(data ?? []), ...pagasComPendencia.values()];
  }

  // Itens prontos pra buscar, desse garçom — o portal dele faz polling nisso pra tocar
  // o alarme sonoro (ver useNotificacaoSonora no front). Não filtra por status da
  // comanda (aberta/fechada_garcom/paga) de propósito: cliente pode pagar adiantado e
  // só receber o prato depois (ver `pagar`, que não exige entrega confirmada pra
  // fechar) — o alerta tem que continuar tocando até o garçom confirmar a entrega,
  // mesmo com a comanda já paga.
  async itensProntos(garcomId: number) {
    const { data: itens } = await this.supabase.client
      .from('order_items')
      .select('id, order_id, quantity, products(name), orders!inner(garcom_id, canal, numero_comanda, mesa_id, cliente_mesa_nome, mesas(numero, nome))')
      .eq('orders.garcom_id', garcomId)
      .eq('orders.canal', 'presencial')
      .eq('status', 'pronto')
      .eq('entregue_garcom', false);

    return (itens ?? []).map((i: any) => ({
      item_id: i.id,
      order_id: i.order_id,
      numero_comanda: i.orders?.numero_comanda ?? i.order_id,
      mesa: i.orders?.mesas ? `Mesa ${i.orders.mesas.numero}${i.orders.mesas.nome ? ' - ' + i.orders.mesas.nome : ''}` : null,
      cliente: i.orders?.cliente_mesa_nome ?? null,
      product_name: i.products?.name,
      quantity: i.quantity,
    }));
  }

  // Fila de preparo do restaurante inteiro (não só as comandas do garçom logado) — o
  // garçom usa isso pra responder ao cliente presencial "quantos faltam antes do meu"
  // e "quanto tempo em média demora", sem precisar ir até a cozinha.
  async filaCozinha(restaurantId: number) {
    const { data: itensRaw, error } = await this.supabase.client
      .from('order_items')
      .select('id, order_id, quantity, status, enviado_em, preparando_em, products(name), orders!inner(restaurant_id, canal, status, numero_comanda, cliente_mesa_nome, mesas(numero, nome))')
      .eq('orders.restaurant_id', restaurantId)
      .eq('orders.canal', 'presencial')
      .in('orders.status', ['aberta', 'fechada_garcom'])
      .in('status', ['enviado', 'preparando'])
      .order('enviado_em', { ascending: true });
    if (error) throw error;

    const itens = (itensRaw ?? []).map((i: any) => ({
      item_id: i.id,
      order_id: i.order_id,
      numero_comanda: i.orders?.numero_comanda ?? i.order_id,
      mesa: i.orders?.mesas ? `Mesa ${i.orders.mesas.numero}${i.orders.mesas.nome ? ' - ' + i.orders.mesas.nome : ''}` : null,
      cliente_mesa_nome: i.orders?.cliente_mesa_nome ?? null,
      product_name: i.products?.name,
      quantity: i.quantity,
      status: i.status,
      enviado_em: i.enviado_em,
      preparando_em: i.preparando_em,
    }));

    // Três médias, sobre itens finalizados hoje: espera (na fila, antes do preparo
    // começar), preparo (tempo ativo de cozinha) e geral (soma das duas, o que o
    // cliente sente desde que pediu até ficar pronto).
    const inicioHoje = new Date();
    inicioHoje.setHours(0, 0, 0, 0);
    const { data: prontosHoje } = await this.supabase.client
      .from('order_items')
      .select('enviado_em, preparando_em, pronto_em, orders!inner(restaurant_id, canal)')
      .eq('orders.restaurant_id', restaurantId)
      .eq('orders.canal', 'presencial')
      .eq('status', 'pronto')
      .not('enviado_em', 'is', null)
      .not('preparando_em', 'is', null)
      .not('pronto_em', 'is', null)
      .gte('pronto_em', inicioHoje.toISOString())
      // Pedido enviado em dia anterior (ficou preso/esquecido) e só marcado pronto hoje
      // não é preparo "de hoje" — entraria como outlier gigante e mentiria a média.
      .gte('enviado_em', inicioHoje.toISOString());

    const media = (segundos: number[]) =>
      segundos.length ? Math.round(segundos.reduce((soma, s) => soma + s, 0) / segundos.length) : null;

    const esperas = (prontosHoje ?? []).map(
      (p: any) => (new Date(p.preparando_em).getTime() - new Date(p.enviado_em).getTime()) / 1000,
    );
    const preparos = (prontosHoje ?? []).map(
      (p: any) => (new Date(p.pronto_em).getTime() - new Date(p.preparando_em).getTime()) / 1000,
    );
    const gerais = (prontosHoje ?? []).map(
      (p: any) => (new Date(p.pronto_em).getTime() - new Date(p.enviado_em).getTime()) / 1000,
    );

    return {
      itens,
      tempoMedioEsperaSegundos: media(esperas),
      tempoMedioPreparoSegundos: media(preparos),
      tempoMedioGeralSegundos: media(gerais),
      amostras: (prontosHoje ?? []).length,
    };
  }

  async obterComanda(comandaId: number, garcomId: number) {
    const comanda = await this.garantirComandaDoGarcom(comandaId, garcomId);

    const { data: itens, error } = await this.supabase.client
      .from('order_items')
      .select('id, product_id, quantity, unit_price, observacao, combo_nome, combo_quantidade, status, enviado_em, entregue_garcom, cortesia, products(name, image_url)')
      .eq('order_id', comandaId)
      .order('id', { ascending: true });
    if (error) throw error;

    const { data: pagamentos } = await this.supabase.client
      .from('comanda_pagamentos')
      .select('id, valor, forma_pagamento, origem, criado_em, taxa_cartao_valor, valor_recebido, troco, troco_via_pix, troco_e_gorjeta, taxa_cartao_prejuizo')
      .eq('order_id', comandaId)
      .order('criado_em', { ascending: true });
    const saldo = await this.saldoDevedor(comandaId);

    // Sugestão de gorjeta exibida pro garçom/cliente antes do fechamento — informativa,
    // o valor de fato lançado é o que o caixa confirma no PDV (pode ajustar).
    const { data: restaurante } = await this.supabase.client
      .from('restaurants')
      .select('gorjeta_percentual, taxa_cartao_percentual')
      .eq('id', comanda.restaurant_id)
      .maybeSingle();
    const percentual = restaurante?.gorjeta_percentual ?? 0;
    // Cortesia não gera gorjeta sugerida — item não cobrado não entra na base do %.
    const subtotalItens = (itens ?? []).filter((i: any) => !i.cortesia).reduce((acc: number, i: any) => acc + i.quantity * i.unit_price, 0);
    const gorjeta_sugestao = { percentual, valor_sugerido: parseFloat(((subtotalItens * percentual) / 100).toFixed(2)) };
    const taxa_cartao_percentual = restaurante?.taxa_cartao_percentual ?? 0;

    return { ...comanda, itens, pagamentos: pagamentos ?? [], saldo, gorjeta_sugestao, taxa_cartao_percentual };
  }

  // `podePularCozinha` default false — envio pra cozinha é obrigatório pro garçom,
  // só o salão (PDV do estabelecimento) insere item sem mandar pra produção. Dono libera
  // por garçom via permissão `pular_cozinha` (ver garcons.service.ts), mesmo padrão de
  // `pagamento_parcial`.
  async adicionarItens(comandaId: number, garcomId: number, itens: ItemComandaBody[], podePularCozinha = false) {
    if (!itens?.length) throw new BadRequestException('Informe ao menos 1 item');

    const comanda = await this.garantirComandaDoGarcom(comandaId, garcomId);
    if (comanda.status !== 'aberta') throw new BadRequestException('Comanda não está aberta');

    const itensDiretos = itens.filter((i) => i.product_id != null);
    const itensCombo = itens.filter((i) => i.combo_id != null);

    const prodIds = itensDiretos.map((i) => i.product_id as number);
    const { data: produtos, error: errProd } = await this.supabase.client
      .from('products')
      .select('id, price, preco_promo, is_active')
      .in('id', prodIds.length ? prodIds : [0]);
    if (errProd) throw errProd;

    const prodMap = Object.fromEntries((produtos ?? []).map((p) => [p.id, p]));
    for (const item of itensDiretos) {
      const prod = prodMap[item.product_id as number];
      if (!prod) throw new BadRequestException(`Produto ${item.product_id} não encontrado`);
      if (!prod.is_active) throw new BadRequestException(`Produto ${item.product_id} inativo`);
    }

    // Combo explode nas linhas dos produtos reais (mesma observação copiada pra cada
    // linha, já que não faz sentido dividir a nota do garçom entre os itens do combo).
    const linhasCombo = (
      await Promise.all(
        itensCombo.map(async (i) => {
          const linhas = await this.combosService.expandir(i.combo_id as number, i.quantity, comanda.restaurant_id);
          return linhas.map((l) => ({ ...l, observacao: i.observacao, nao_enviar_cozinha: podePularCozinha && i.nao_enviar_cozinha }));
        }),
      )
    ).flat();

    const linhasDiretas: (ItemExpandido & { observacao?: string; nao_enviar_cozinha?: boolean })[] = itensDiretos.map((i) => ({
      product_id: i.product_id as number,
      quantity: i.quantity,
      unit_price: precoVenda(prodMap[i.product_id as number]),
      observacao: i.observacao,
      nao_enviar_cozinha: podePularCozinha && i.nao_enviar_cozinha,
    }));

    const linhasFinais = [...linhasDiretas, ...linhasCombo];

    const { error } = await this.supabase.client.from('order_items').insert(
      linhasFinais.map((l) => ({
        order_id: comandaId,
        product_id: l.product_id,
        quantity: l.quantity,
        unit_price: l.unit_price,
        observacao: l.observacao?.trim() || null,
        combo_nome: l.combo_nome ?? null,
        combo_quantidade: l.combo_quantidade ?? null,
        status: l.nao_enviar_cozinha ? 'sem_preparo' : 'pendente',
      })),
    );
    if (error) throw error;

    await this.estoque.decrementarItens(linhasFinais);

    await this.recalcularTotal(comandaId);
    return this.obterComanda(comandaId, garcomId);
  }

  private async garantirItemPendenteDoGarcom(comandaId: number, garcomId: number, itemId: number) {
    await this.garantirComandaDoGarcom(comandaId, garcomId);

    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status, product_id, quantity')
      .eq('id', itemId)
      .eq('order_id', comandaId)
      .maybeSingle();
    if (!item) throw new NotFoundException('Item não encontrado');
    // Depois de enviado pro setor (ou marcado como "já feito", sem passar pela
    // cozinha), só o estabelecimento (PDV) pode remover — o garçom não edita/cancela
    // mais nada que já saiu do estado editável.
    if (item.status !== 'pendente') throw new ForbiddenException('Item já foi enviado ou marcado como feito — só o estabelecimento pode alterar');
    return item;
  }

  async editarItem(comandaId: number, garcomId: number, itemId: number, body: { quantity?: number; observacao?: string }) {
    const item = await this.garantirItemPendenteDoGarcom(comandaId, garcomId, itemId);

    const update: Record<string, unknown> = {};
    if (body.quantity !== undefined) {
      if (body.quantity < 1) throw new BadRequestException('Quantidade mínima é 1');
      update.quantity = body.quantity;
    }
    if (body.observacao !== undefined) update.observacao = body.observacao?.trim() || null;

    const { error } = await this.supabase.client.from('order_items').update(update).eq('id', itemId);
    if (error) throw error;

    if (body.quantity !== undefined && body.quantity !== item.quantity) {
      await this.estoque.ajustarPorDelta(item.product_id, item.quantity, body.quantity);
    }

    await this.recalcularTotal(comandaId);
    return this.obterComanda(comandaId, garcomId);
  }

  // Observação pode ser editada/incluída mesmo depois do item já enviado pro setor —
  // diferente de quantidade/remoção (travadas após enviado), esquecer a observação é
  // erro comum do garçom e não deve exigir cancelar/reenviar o item inteiro.
  async editarObservacaoItem(comandaId: number, garcomId: number, itemId: number, observacao: string) {
    await this.garantirComandaDoGarcom(comandaId, garcomId);

    const { data: item } = await this.supabase.client
      .from('order_items').select('id').eq('id', itemId).eq('order_id', comandaId).maybeSingle();
    if (!item) throw new NotFoundException('Item não encontrado');

    const { error } = await this.supabase.client
      .from('order_items').update({ observacao: observacao?.trim() || null }).eq('id', itemId);
    if (error) throw error;

    return this.obterComanda(comandaId, garcomId);
  }

  async removerItem(comandaId: number, garcomId: number, itemId: number) {
    const item = await this.garantirItemPendenteDoGarcom(comandaId, garcomId, itemId);

    const { error } = await this.supabase.client.from('order_items').delete().eq('id', itemId);
    if (error) throw error;

    await this.estoque.restaurarItens([{ product_id: item.product_id, quantity: item.quantity }]);

    await this.recalcularTotal(comandaId);
    return this.obterComanda(comandaId, garcomId);
  }

  // Separa itens escolhidos pra uma comanda avulsa nova — pro caso de um cliente da
  // mesa querer pagar só o que ele consumiu, sem mexer no resto da conta dos outros.
  // Não exige item "pendente" (diferente de editar/remover item) — separa pra cobrança
  // vale pra itens já enviados/prontos também, só muda quem paga por eles.
  async dividirComanda(comandaId: number, garcomId: number, itemIds: number[], clienteNome: string, clienteTelefone?: string) {
    if (!itemIds?.length) throw new BadRequestException('Selecione ao menos 1 item pra separar');
    if (!clienteNome?.trim()) throw new BadRequestException('Informe o nome do cliente da nova comanda');

    const origem = await this.garantirComandaDoGarcom(comandaId, garcomId);
    if (origem.status !== 'aberta') throw new BadRequestException('Só é possível dividir comandas abertas');

    const { data: itensOrigem } = await this.supabase.client
      .from('order_items').select('id').eq('order_id', comandaId);
    const idsValidos = new Set((itensOrigem ?? []).map((i: any) => i.id));
    const idsParaMover = [...new Set(itemIds)].filter((id) => idsValidos.has(id));
    if (!idsParaMover.length) throw new BadRequestException('Nenhum item válido selecionado');
    if (idsParaMover.length === idsValidos.size) {
      throw new BadRequestException('Selecione menos que todos os itens — pra mover a comanda inteira use transferir');
    }

    const { data: caixaAberto } = await this.supabase.client
      .from('caixas').select('id').eq('restaurant_id', origem.restaurant_id).eq('status', 'aberto').maybeSingle();

    const { data: novaComanda, error: errNova } = await this.supabase.client
      .from('orders')
      .insert({
        restaurant_id: origem.restaurant_id,
        canal: 'presencial',
        status: 'aberta',
        garcom_id: garcomId,
        cliente_mesa_nome: clienteNome.trim(),
        cliente_mesa_telefone: clienteTelefone?.trim() || null,
        total: 0,
        caixa_id: caixaAberto?.id ?? null,
      })
      .select('id')
      .single();
    if (errNova) throw errNova;

    const { error: errMove } = await this.supabase.client
      .from('order_items')
      .update({ order_id: novaComanda.id })
      .eq('order_id', comandaId)
      .in('id', idsParaMover);
    if (errMove) throw errMove;

    await this.recalcularTotal(comandaId);
    await this.recalcularTotal(novaComanda.id);

    return { ok: true, comanda_nova_id: novaComanda.id };
  }

  // Garçom confirma que levou o item até a mesa — a partir do momento que o Bar/Cozinha
  // já iniciou o preparo ('preparando' ou 'pronto', ver iniciarPreparoItem/marcarItemPronto
  // em restaurante.service.ts). Também força status pra 'pronto' se ainda tava 'preparando'
  // — garçom pode confirmar antes do Bar clicar o próprio "Entregue", e o item precisa sair
  // da fila ativa do Painel do Bar (senão fica preso lá achando que falta ação do Bar).
  // entregue_garcom é coluna própria, não mexe no status compartilhado com delivery.
  async confirmarEntregaItem(comandaId: number, garcomId: number, itemId: number) {
    await this.garantirComandaDoGarcom(comandaId, garcomId);

    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status, pronto_em')
      .eq('id', itemId)
      .eq('order_id', comandaId)
      .maybeSingle();
    if (!item) throw new NotFoundException('Item não encontrado');
    if (item.status !== 'preparando' && item.status !== 'pronto') {
      throw new ForbiddenException('Item ainda não está em preparo');
    }

    // garcom_indo_buscar NÃO reseta aqui de propósito — fica ligado pra Cozinha/Bar/
    // Produção trocarem o banner "Garçom vindo buscar" por "Já entregue pelo garçom"
    // (fecha o ciclo visual), em vez de o banner simplesmente sumir.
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

    return this.obterComanda(comandaId, garcomId);
  }

  // Garçom clica "Indo buscar" no alerta de prato pronto — só sinaliza pra Cozinha/Bar/
  // Produção (banner "Garçom vindo buscar"), não muda status nem confirma entrega.
  // Exige item já pronto (mesmo estágio do alerta que dispara o botão).
  async indoBuscarItem(comandaId: number, garcomId: number, itemId: number) {
    await this.garantirComandaDoGarcom(comandaId, garcomId);

    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status')
      .eq('id', itemId)
      .eq('order_id', comandaId)
      .maybeSingle();
    if (!item) throw new NotFoundException('Item não encontrado');
    if (item.status !== 'pronto') throw new ForbiddenException('Item ainda não está pronto');

    const { error } = await this.supabase.client.from('order_items').update({ garcom_indo_buscar: true }).eq('id', itemId);
    if (error) throw error;

    return { ok: true };
  }

  // Garçom marca que NÃO conseguiu entregar um item já pronto — volta pra fila de preparo
  // (status 'enviado', mesma etapa do início) e liga garcom_nao_entregou pra Cozinha/Bar/
  // Produção destacarem com borda vermelha + aviso. A flag só desliga quando o garçom
  // confirmar a entrega de verdade depois (confirmarEntregaItem acima), mesmo que o item
  // passe de novo por preparando/pronto nesse meio tempo — pedido explícito do usuário.
  async naoEntregarItem(comandaId: number, garcomId: number, itemId: number) {
    await this.garantirComandaDoGarcom(comandaId, garcomId);

    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status')
      .eq('id', itemId)
      .eq('order_id', comandaId)
      .maybeSingle();
    if (!item) throw new NotFoundException('Item não encontrado');
    if (item.status !== 'pronto') {
      throw new ForbiddenException('Item ainda não está pronto');
    }

    const { error } = await this.supabase.client
      .from('order_items')
      .update({ status: 'enviado', entregue_garcom: false, entregue_em: null, garcom_nao_entregou: true, garcom_indo_buscar: false })
      .eq('id', itemId);
    if (error) throw error;

    return this.obterComanda(comandaId, garcomId);
  }

  // Corrige nome/telefone do cliente digitados errado na abertura — o garçom só corrige
  // enquanto a comanda ainda tá com ele (não faz sentido depois de paga/cancelada).
  async editarClienteMesa(comandaId: number, garcomId: number, body: { cliente_nome: string; cliente_telefone: string }) {
    const comanda = await this.garantirComandaDoGarcom(comandaId, garcomId);
    if (!['aberta', 'fechada_garcom'].includes(comanda.status)) {
      throw new BadRequestException('Só é possível editar comandas abertas ou aguardando pagamento');
    }
    if (!body.cliente_nome?.trim() || !body.cliente_telefone?.trim()) {
      throw new BadRequestException('Nome e telefone do cliente são obrigatórios');
    }

    const { error } = await this.supabase.client
      .from('orders')
      .update({ cliente_mesa_nome: body.cliente_nome.trim(), cliente_mesa_telefone: body.cliente_telefone.trim() })
      .eq('id', comandaId);
    if (error) throw error;

    return this.obterComanda(comandaId, garcomId);
  }

  // Excluir/cancelar comanda é exclusivo do estabelecimento (via PDV) — garçom não tem
  // mais essa ação (só o dono decide, evita comanda sumir sem o caixa saber).

  // Marcador seguro pra "negrito desligado" — o comando ESC/POS real (ESC E 0x00) tem um
  // byte NUL, que o Postgres TEXT não aceita (quebra o insert). Guardamos esse marcador no
  // banco e só trocamos pelo byte real em printers.py, na hora de mandar pra impressora.
  private static readonly MARCADOR_NEGRITO_OFF = '\x01BOLDOFF\x01';

  // Impressora térmica não usa a mesma codepage do texto enviado (cp850) — byte de acento
  // acaba sendo lido como início de caractere multi-byte, "comendo" a letra seguinte junto
  // (ex.: "Pão com Queijo" saía "P com Queijo"). Solução robusta e independente de firmware:
  // tira o acento antes de imprimir, garantindo ASCII puro em qualquer impressora.
  private removerAcentos(texto: string): string {
    return texto.normalize('NFD').replace(new RegExp('[\\u0300-\\u036f]', 'g'), '');
  }

  // Código de barras CODE128 (subset C — só dígitos, mais compacto) via comando ESC/POS
  // "GS k" no formato de tamanho explícito (m=73), sem terminador NUL — mesma restrição do
  // Postgres TEXT que já vale pro resto do ticket (ver MARCADOR_NEGRITO_OFF acima). O valor
  // codificado é o número da comanda com zero-padding par (Subset C exige par de dígitos),
  // igual ao usado no fallback de navegador (ver barcodeValue em utils/printComanda.js) —
  // assim o leitor devolve o mesmo texto pra buscar a comanda em qualquer um dos dois casos.
  // Obs: formato validado contra a spec ESC/POS padrão (Epson TM/clones); não testado ainda
  // em impressora física — se algum modelo não reconhecer, o pior caso é essas linhas saírem
  // como lixo no papel, sem afetar o resto do ticket.
  private gerarBarcodeEscPos(numeroComanda: number): string {
    let codigo = String(numeroComanda).padStart(8, '0');
    if (codigo.length % 2 !== 0) codigo = '0' + codigo;

    const GS_HRI_ABAIXO = '\x1d\x48\x02'; // GS H 2 — texto legível impresso abaixo do código
    const GS_ALTURA = '\x1d\x68\x50'; // GS h 80 — altura em pontos
    const GS_LARGURA = '\x1d\x77\x02'; // GS w 2 — largura do módulo (fina, cabe no papel de 58/80mm)
    const dados = `{C${codigo}`; // {C = seleciona Code Set C (numérico) do CODE128
    const GS_BARCODE = '\x1d\x6b\x49' + String.fromCharCode(dados.length) + dados; // GS k 73 n [dados]

    return GS_HRI_ABAIXO + GS_ALTURA + GS_LARGURA + GS_BARCODE;
  }

  formatarTicketTexto(
    setor: string,
    comanda: {
      numero_comanda?: number | null;
      mesas?: { numero: number; nome: string | null } | null;
      cliente_mesa_nome?: string | null;
      cliente_mesa_telefone?: string | null;
      garcons?: { nome: string } | null;
    },
    itens: { product_name?: string; quantity: number; description?: string | null; observacao?: string | null }[],
  ): string {
    // ESC/POS: fonte dupla (altura+largura) pra facilitar leitura em impressora térmica
    // (pedido de acessibilidade — usuário com baixa visão lê o ticket na cozinha/bar).
    // Nota: não dá pra mandar um byte 0x00 (reset de fonte) — Postgres TEXT não aceita
    // NUL embutido, o insert falha silenciosamente. Cada ticket novo já reinicializa a
    // impressora (ESC_INIT = ESC @) então não precisa resetar a fonte no fim deste.
    const ESC_INIT = '\x1b\x40';
    const FONTE_DUPLA = '\x1d\x21\x11';
    const NEGRITO_ON = '\x1b\x45\x01';
    const NEGRITO_OFF = SalaoService.MARCADOR_NEGRITO_OFF;

    const linhas: string[] = [];
    linhas.push(ESC_INIT + FONTE_DUPLA);
    linhas.push(this.removerAcentos(setor.toUpperCase()));
    if (comanda.mesas) {
      linhas.push(
        this.removerAcentos(`Mesa ${comanda.mesas.numero}${comanda.mesas.nome ? ' - ' + comanda.mesas.nome : ''}`),
      );
    }
    // Impressora térmica só alimenta o papel pra frente (não tem como "voltar" pra
    // desenhar ao lado do título) — diferente do ticket de navegador, aqui o código de
    // barras fica empilhado logo no topo, não lado a lado.
    if (comanda.numero_comanda) linhas.push(this.gerarBarcodeEscPos(comanda.numero_comanda));
    if (comanda.garcons?.nome) linhas.push(this.removerAcentos(`Garcom: ${comanda.garcons.nome}`));
    if (comanda.cliente_mesa_nome) linhas.push(this.removerAcentos(`Cliente: ${comanda.cliente_mesa_nome}`));
    if (comanda.cliente_mesa_telefone) linhas.push(`Whatsapp: ${comanda.cliente_mesa_telefone}`);
    linhas.push(new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
    linhas.push('--------------------------------');
    itens.forEach((item, idx) => {
      linhas.push(`${NEGRITO_ON}${this.removerAcentos(item.product_name ?? 'Produto')}${NEGRITO_OFF}`);
      linhas.push(`${NEGRITO_ON}Qtd: ${item.quantity}${NEGRITO_OFF}`);
      if (item.description) linhas.push(this.removerAcentos(`Descricao: ${item.description}`));
      if (item.observacao) linhas.push(this.removerAcentos(`Obs: ${item.observacao}`));
      if (idx < itens.length - 1) {
        linhas.push('');
        linhas.push('---------------');
      }
    });
    linhas.push('--------------------------------');
    return linhas.join('\n');
  }

  // Recibo do cliente (pagamento final / venda direta) — mesma ideia do ticket de setor,
  // mas com preço/subtotal/desconto/gorjeta/total/forma de pagamento, pra impressora
  // configurada em Config > "Impressora do recibo" (ver restaurante.service.ts).
  formatarReciboTexto(
    restauranteNome: string,
    comanda: {
      numero_comanda?: number | null;
      mesas?: { numero: number; nome: string | null } | null;
      mesa_id?: number | null;
      cliente_mesa_nome?: string | null;
    },
    itens: { product_name?: string; quantity: number; unit_price?: number }[],
    valores: {
      subtotal: number;
      desconto?: number;
      acrescimo?: number;
      gorjeta?: number;
      taxaCartao?: number;
      total: number;
      formaPagamento: string;
      trocoDado?: number;
      trocoViaPix?: boolean;
    },
    pagamentos?: { valor: number; forma_pagamento: string; origem: string; taxa_cartao_valor?: number; valor_recebido?: number | null; troco?: number | null; troco_via_pix?: boolean | null }[],
  ): string {
    const fmt = (v?: number) => (v ?? 0).toFixed(2).replace('.', ',');
    const PAGAMENTO_LABEL: Record<string, string> = { pix: 'PIX', credit_card: 'Cartao', debit_card: 'Debito', cash: 'Dinheiro' };
    const NEGRITO_ON = '\x1b\x45\x01';
    const NEGRITO_OFF = SalaoService.MARCADOR_NEGRITO_OFF;

    const linhas: string[] = [];
    linhas.push('\x1b\x40');
    linhas.push(this.removerAcentos(restauranteNome ?? 'RESTAURANTE'));
    linhas.push('RECIBO DE PAGAMENTO');
    linhas.push(comanda.mesa_id ? this.removerAcentos(`Mesa ${comanda.mesas?.numero ?? comanda.mesa_id}`) : 'Venda balcao');
    if (comanda.numero_comanda) linhas.push(this.gerarBarcodeEscPos(comanda.numero_comanda));
    if (comanda.cliente_mesa_nome) linhas.push(this.removerAcentos(comanda.cliente_mesa_nome));
    linhas.push(new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
    linhas.push('--------------------------------');
    const LARGURA_LINHA = 32;
    for (const item of itens) {
      const qtd = `${item.quantity}x`.padEnd(4);
      const valorTxt = `R$ ${fmt((item.quantity ?? 0) * (item.unit_price ?? 0))}`;
      const espacoDesc = Math.max(LARGURA_LINHA - qtd.length - valorTxt.length, 1);
      const desc = this.removerAcentos(item.product_name ?? 'Produto').slice(0, espacoDesc).padEnd(espacoDesc);
      linhas.push(`${qtd}${desc}${valorTxt}`);
    }
    linhas.push('--------------------------------');
    linhas.push(`Subtotal: R$ ${fmt(valores.subtotal)}`);
    if (valores.desconto) linhas.push(`Desconto: - R$ ${fmt(valores.desconto)}`);
    if (valores.acrescimo) linhas.push(`Acrescimo: + R$ ${fmt(valores.acrescimo)}`);
    if (valores.gorjeta) linhas.push(`Gorjeta: R$ ${fmt(valores.gorjeta)}`);
    if (valores.taxaCartao) linhas.push(`Taxa cartao: + R$ ${fmt(valores.taxaCartao)}`);
    linhas.push(`${NEGRITO_ON}TOTAL: R$ ${fmt(valores.total)}${NEGRITO_OFF}`);
    if (pagamentos?.length) {
      linhas.push('--------------------------------');
      linhas.push('Pagamentos:');
      for (const p of pagamentos) {
        const origemLabel = p.origem === 'garcom' ? 'garcom' : 'caixa';
        const taxaP = p.taxa_cartao_valor ? ` + taxa R$ ${fmt(p.taxa_cartao_valor)}` : '';
        linhas.push(`${PAGAMENTO_LABEL[p.forma_pagamento] ?? p.forma_pagamento} (${origemLabel}): R$ ${fmt(p.valor + (p.taxa_cartao_valor ?? 0))}${taxaP}`);
        if (p.forma_pagamento === 'cash' && p.valor_recebido != null) {
          const trocoLabel = p.troco_via_pix ? 'Troco (Pix)' : 'Troco';
          linhas.push(`  Dinheiro: R$ ${fmt(p.valor_recebido)} - ${trocoLabel}: R$ ${fmt(p.troco ?? 0)}`);
        }
      }
    } else {
      linhas.push(`Pagamento: ${PAGAMENTO_LABEL[valores.formaPagamento] ?? valores.formaPagamento}`);
    }
    if (valores.trocoDado) linhas.push(`${valores.trocoViaPix ? 'Troco (Pix)' : 'Troco'}: R$ ${fmt(valores.trocoDado)}`);
    linhas.push('--------------------------------');
    linhas.push('Obrigado pela preferencia!');
    return linhas.join('\n');
  }

  // Imprime o recibo de venda na impressora configurada (Config > impressora do recibo)
  // se pareada com agente local; senão devolve os dados pro front cair no fallback do
  // navegador (printReciboCliente), como já acontecia antes dessa config existir.
  async imprimirReciboSeConfigurado(
    restaurantId: number,
    comanda: any,
    itens: { product_name?: string; quantity: number; unit_price?: number }[],
    valores: { subtotal: number; desconto?: number; acrescimo?: number; gorjeta?: number; taxaCartao?: number; total: number; formaPagamento: string; trocoDado?: number; trocoViaPix?: boolean },
    pagamentos?: { valor: number; forma_pagamento: string; origem: string; taxa_cartao_valor?: number; valor_recebido?: number | null; troco?: number | null; troco_via_pix?: boolean | null }[],
  ): Promise<{ via: 'agente' } | { via: 'navegador' }> {
    const { data: restaurante } = await this.supabase.client
      .from('restaurants')
      .select('name, recibo_impressora_id')
      .eq('id', restaurantId)
      .maybeSingle();
    const impressoraId = (restaurante as any)?.recibo_impressora_id;
    if (!impressoraId) return { via: 'navegador' };

    const { data: impressora } = await this.supabase.client
      .from('impressoras')
      .select('id, nome_sistema, espaco_corte_linhas, espaco_inicio_linhas')
      .eq('id', impressoraId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!impressora?.nome_sistema) return { via: 'navegador' };

    const conteudo = this.formatarReciboTexto((restaurante as any)?.name, comanda, itens, valores, pagamentos);
    await this.supabase.client.from('impressao_jobs').insert({
      restaurant_id: restaurantId,
      impressora_id: impressoraId,
      conteudo: aplicarEspacoInicio(aplicarEspacoCorte(conteudo, (impressora as any).espaco_corte_linhas), (impressora as any).espaco_inicio_linhas),
    });
    return { via: 'agente' };
  }

  // Ticket de conferência pedido pelo caixa antes de fechar a conta — `valores` vem
  // preenchido com o que está na tela (desconto/acréscimo/gorjeta/taxa/forma). O
  // cliente (QR, sem login) só pode solicitar conferência, nunca gerar isso direto.
  formatarConferenciaTexto(
    restauranteNome: string,
    comanda: { numero_comanda?: number | null; mesas?: { numero: number; nome: string | null } | null; cliente_mesa_nome?: string | null; garcons?: { nome: string } | null },
    itens: { product_name?: string; quantity: number; unit_price?: number }[],
    valores: { desconto?: number; acrescimo?: number; gorjeta?: number; taxaCartao?: number; formaPagamento?: string },
    pagamentos?: { valor: number; forma_pagamento: string; origem: string; taxa_cartao_valor?: number }[],
  ): string {
    const fmt = (v?: number) => (v ?? 0).toFixed(2).replace('.', ',');
    const NEGRITO_ON = '\x1b\x45\x01';
    const NEGRITO_OFF = SalaoService.MARCADOR_NEGRITO_OFF;
    const PAGAMENTO_LABEL: Record<string, string> = { pix: 'PIX', credit_card: 'Cartao', debit_card: 'Debito', cash: 'Dinheiro' };

    const linhas: string[] = [];
    linhas.push('\x1b\x40');
    linhas.push(this.removerAcentos(restauranteNome ?? 'RESTAURANTE'));
    linhas.push('CONFERENCIA - NAO E RECIBO FISCAL');
    if (comanda.mesas) {
      linhas.push(this.removerAcentos(`Mesa ${comanda.mesas.numero}${comanda.mesas.nome ? ' - ' + comanda.mesas.nome : ''}`));
    }
    if (comanda.numero_comanda) linhas.push(this.gerarBarcodeEscPos(comanda.numero_comanda));
    if (comanda.cliente_mesa_nome) linhas.push(this.removerAcentos(comanda.cliente_mesa_nome));
    if (comanda.garcons?.nome) linhas.push(this.removerAcentos(`Garcom: ${comanda.garcons.nome}`));
    linhas.push(new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }));
    linhas.push('--------------------------------');
    let subtotal = 0;
    for (const item of itens) {
      const totalItem = (item.quantity ?? 0) * (item.unit_price ?? 0);
      subtotal += totalItem;
      linhas.push(this.removerAcentos(`${item.quantity}x ${item.product_name ?? 'Produto'}`));
      linhas.push(`R$ ${fmt(totalItem)}`);
    }
    linhas.push('--------------------------------');
    const { desconto = 0, acrescimo = 0, gorjeta = 0, taxaCartao = 0, formaPagamento } = valores;
    const total = subtotal - desconto + acrescimo + gorjeta + taxaCartao;
    linhas.push(`Subtotal: R$ ${fmt(subtotal)}`);
    if (desconto) linhas.push(`Desconto: - R$ ${fmt(desconto)}`);
    if (acrescimo) linhas.push(`Acrescimo: + R$ ${fmt(acrescimo)}`);
    if (gorjeta) linhas.push(`Gorjeta: + R$ ${fmt(gorjeta)}`);
    if (taxaCartao) linhas.push(`Taxa cartao: + R$ ${fmt(taxaCartao)}`);
    linhas.push(`${NEGRITO_ON}TOTAL: R$ ${fmt(total)}${NEGRITO_OFF}`);
    if (pagamentos?.length) {
      linhas.push('--------------------------------');
      linhas.push('Ja pago:');
      for (const p of pagamentos) {
        const origemLabel = p.origem === 'garcom' ? 'garcom' : 'caixa';
        const taxaP = p.taxa_cartao_valor ? ` + taxa R$ ${fmt(p.taxa_cartao_valor)}` : '';
        linhas.push(`${PAGAMENTO_LABEL[p.forma_pagamento] ?? p.forma_pagamento} (${origemLabel}): R$ ${fmt(p.valor + (p.taxa_cartao_valor ?? 0))}${taxaP}`);
      }
    } else if (formaPagamento) {
      linhas.push(`Forma de pagamento: ${PAGAMENTO_LABEL[formaPagamento] ?? formaPagamento}`);
    }
    linhas.push('--------------------------------');
    linhas.push('Peca ao garcom pra fechar a conta');
    return linhas.join('\n');
  }

  // Cliente só pode SOLICITAR conferência (sem login, tela pública) — nunca mandar
  // nada pra impressão direto. Só marca o pedido; quem imprime de fato é o caixa,
  // via imprimirConferencia do PDV (que também limpa esse campo ao atender).
  async solicitarConferencia(token: string): Promise<{ ok: true } | { ok: false; motivo: 'nao_encontrada' }> {
    const { data: comanda } = await this.supabase.client
      .from('orders')
      .select('id')
      .eq('tracking_token', token)
      .eq('canal', 'presencial')
      .in('status', ['aberta', 'fechada_garcom'])
      .maybeSingle();
    if (!comanda) return { ok: false, motivo: 'nao_encontrada' };

    const { error } = await this.supabase.client
      .from('orders')
      .update({ conferencia_solicitada_em: new Date().toISOString() })
      .eq('id', comanda.id)
      .is('conferencia_solicitada_em', null);
    if (error) throw error;
    return { ok: true };
  }

  // Garçom clica "OK, entendi" no alerta de conferência — só limpa a visão DELE
  // (badge some da mesa/"Minhas comandas"). O caixa continua vendo até imprimir de
  // verdade (conferencia_solicitada_em intocado, fluxo próprio já existente).
  async marcarConferenciaVista(comandaId: number, garcomId: number) {
    await this.garantirComandaDoGarcom(comandaId, garcomId);
    const { error } = await this.supabase.client
      .from('orders')
      .update({ conferencia_vista_garcom_em: new Date().toISOString() })
      .eq('id', comandaId);
    if (error) throw error;
    return { ok: true };
  }

  async enviarItens(comandaId: number, garcomId: number) {
    const comanda = await this.garantirComandaDoGarcom(comandaId, garcomId);
    return this.processarEnvioPendentes(comandaId, comanda);
  }

  // Mesmo processamento de envio/impressão, chamado pelo lado do estabelecimento (PDV) quando
  // o dono/caixa inclui um item direto na comanda — não precisa do garçom "enviar" separado.
  async enviarItensComoRestaurante(comandaId: number, comanda: any) {
    return this.processarEnvioPendentes(comandaId, comanda);
  }

  // Envia só um item específico (ex.: unidade extra incluída num item já enviado, ver
  // SalaoPdvService.incluirMaisUnidade) sem disparar os demais pendentes da comanda —
  // o garçom pode ainda não ter decidido enviar o resto do que está sendo lançado.
  async enviarItemEspecifico(comandaId: number, comanda: any, itemId: number) {
    return this.processarEnvioPendentes(comandaId, comanda, [itemId]);
  }

  private async processarEnvioPendentes(comandaId: number, comanda: any, itemIds?: number[]) {
    let query = this.supabase.client
      .from('order_items')
      .select('id, product_id, quantity, observacao, products(name, description, impressora_id)')
      .eq('order_id', comandaId)
      .eq('status', 'pendente');
    if (itemIds?.length) query = query.in('id', itemIds);
    const { data: pendentes, error } = await query;
    if (error) throw error;
    if (!pendentes?.length) return { grupos: [] };

    const agora = new Date().toISOString();

    // Ponto de preparo exclusivo: se o garçom dono da comanda está na lista de
    // exclusivos de alguma variante do ponto base do item (ex.: "Bar 2" exclusivo
    // do Robson, variante de "Bar"), o item é redirecionado pra variante em vez
    // do ponto base. Sem variante que bata (ou comanda sem garçom, ex. balcão),
    // segue pro ponto base normal.
    const baseIds = [...new Set((pendentes as any[]).map((p) => p.products?.impressora_id).filter(Boolean))] as number[];
    const overridePorBase = new Map<number, number>();
    if (comanda.garcom_id && baseIds.length) {
      const { data: variantes, error: errVar } = await this.supabase.client
        .from('impressoras')
        .select('id, ponto_preparo_base_id')
        .eq('restaurant_id', comanda.restaurant_id)
        .in('ponto_preparo_base_id', baseIds)
        .contains('garcons_exclusivos_ids', [comanda.garcom_id]);
      if (errVar) throw errVar;
      for (const v of variantes ?? []) overridePorBase.set((v as any).ponto_preparo_base_id, (v as any).id);
    }

    const idsResolvidos = (pendentes as any[]).map((p) => {
      const base = p.products?.impressora_id ?? null;
      return base ? (overridePorBase.get(base) ?? base) : null;
    });
    const idsParaBuscar = [...new Set(idsResolvidos.filter((id): id is number => id != null))];
    let impressorasInfo: any[] = [];
    if (idsParaBuscar.length) {
      const { data, error: errImp } = await this.supabase.client
        .from('impressoras')
        .select('id, nome, setor, nome_sistema, espaco_corte_linhas, espaco_inicio_linhas')
        .in('id', idsParaBuscar);
      if (errImp) throw errImp;
      impressorasInfo = data ?? [];
    }
    const infoPorId = new Map<number, any>(impressorasInfo.map((i: any): [number, any] => [i.id, i]));

    await this.supabase.client
      .from('order_items')
      .update({ status: 'enviado', enviado_em: agora })
      .in(
        'id',
        pendentes.map((p: any) => p.id),
      );

    const grupos = new Map<string, { setor: string; impressora_id: number | null; impressora_nome: string | null; nome_sistema: string | null; espaco_corte_linhas: number | null; espaco_inicio_linhas: number | null; itens: any[] }>();
    for (let i = 0; i < (pendentes as any[]).length; i++) {
      const item = (pendentes as any[])[i];
      const impressoraId = idsResolvidos[i];
      if (impressoraId) {
        await this.supabase.client.from('order_items').update({ impressora_id: impressoraId }).eq('id', item.id);
      }
      const info = impressoraId ? infoPorId.get(impressoraId) : null;
      const chave = impressoraId ? String(impressoraId) : 'sem-impressora';
      if (!grupos.has(chave)) {
        grupos.set(chave, {
          setor: info?.setor ?? 'Sem setor',
          impressora_id: impressoraId ?? null,
          impressora_nome: info?.nome ?? null,
          nome_sistema: info?.nome_sistema ?? null,
          espaco_corte_linhas: info?.espaco_corte_linhas ?? null,
          espaco_inicio_linhas: info?.espaco_inicio_linhas ?? null,
          itens: [],
        });
      }
      grupos.get(chave)!.itens.push({
        product_name: item.products?.name,
        description: item.products?.description,
        quantity: item.quantity,
        observacao: item.observacao,
      });
    }

    // Impressoras com agente local pareado (nome_sistema preenchido) viram um job de
    // impressão na fila — o agente Python puxa e imprime. As demais continuam caindo
    // no fallback de window.print() no navegador (grupos devolvidos pro frontend).
    const gruposParaNavegador: any[] = [];
    for (const grupo of grupos.values()) {
      if (grupo.nome_sistema && grupo.impressora_id) {
        const conteudo = this.formatarTicketTexto(grupo.setor, comanda as any, grupo.itens);
        const { error: errJob } = await this.supabase.client.from('impressao_jobs').insert({
          restaurant_id: comanda.restaurant_id,
          impressora_id: grupo.impressora_id,
          conteudo: aplicarEspacoInicio(aplicarEspacoCorte(conteudo, grupo.espaco_corte_linhas), grupo.espaco_inicio_linhas),
        });
        if (errJob) throw errJob;
      } else {
        gruposParaNavegador.push({ setor: grupo.setor, impressora_nome: grupo.impressora_nome, itens: grupo.itens });
      }
    }

    return { grupos: gruposParaNavegador };
  }

  // Reimpressão manual pedida na tela de KDS por setor — regera o ticket do grupo
  // (comanda + itens já enviados pra essa impressora) e reenvia pro mesmo destino
  // de sempre (fila do agente local ou fallback pro navegador).
  // Reimpressão por item (não por comanda inteira) — pedido explícito: cada prato tem
  // seu próprio ticket, imprimir de novo não deve reimprimir os outros itens da mesa junto.
  async reimprimirItem(itemId: number, restaurantId: number) {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, quantity, observacao, impressora_id, order_id, products(name, description), orders(id, restaurant_id, numero_comanda, mesas(numero, nome), cliente_mesa_nome, cliente_mesa_telefone, garcons(nome))')
      .eq('id', itemId)
      .maybeSingle();
    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }
    if (!item.impressora_id) throw new BadRequestException('Item sem impressora associada');

    const { data: impressora } = await this.supabase.client
      .from('impressoras')
      .select('id, nome, setor, nome_sistema, espaco_corte_linhas, espaco_inicio_linhas')
      .eq('id', item.impressora_id)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!impressora) throw new NotFoundException('Impressora não encontrada');

    const itensFormatados = [{
      product_name: (item as any).products?.name,
      description: (item as any).products?.description,
      quantity: item.quantity,
      observacao: item.observacao,
    }];
    const conteudo = this.formatarTicketTexto((impressora as any).setor, (item as any).orders, itensFormatados);

    if ((impressora as any).nome_sistema) {
      const { error } = await this.supabase.client.from('impressao_jobs').insert({
        restaurant_id: restaurantId,
        impressora_id: item.impressora_id,
        conteudo: aplicarEspacoInicio(aplicarEspacoCorte(conteudo, (impressora as any).espaco_corte_linhas), (impressora as any).espaco_inicio_linhas),
      });
      if (error) throw error;
      return { ok: true, via: 'agente' };
    }

    return { ok: true, via: 'navegador', setor: (impressora as any).setor, impressora_nome: (impressora as any).nome, itens: itensFormatados };
  }

  // Resgate de item que ficou "preso" sem setor: produto sem impressora configurada no
  // cadastro faz o item ser marcado 'enviado' mas nunca aparecer em nenhuma tela de KDS
  // (todas filtram por impressora_id, e o item fica com impressora_id null pra sempre).
  // O estabelecimento escolhe manualmente pra qual setor mandar agora — atribui a
  // impressora no item e gera o ticket, igual reimprimirItem faz, mas sem exigir que o
  // item já tivesse uma impressora associada.
  async reenviarItemParaSetor(itemId: number, restaurantId: number, novaImpressoraId: number) {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status, quantity, observacao, order_id, products(name, description), orders(id, restaurant_id, numero_comanda, mesas(numero, nome), cliente_mesa_nome, cliente_mesa_telefone, garcons(nome))')
      .eq('id', itemId)
      .maybeSingle();
    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }
    if (!['enviado', 'preparando'].includes(item.status)) {
      throw new BadRequestException('Item não está mais aguardando ou em preparo');
    }

    const { data: impressora } = await this.supabase.client
      .from('impressoras')
      .select('id, nome, setor, nome_sistema, espaco_corte_linhas, espaco_inicio_linhas')
      .eq('id', novaImpressoraId)
      .eq('restaurant_id', restaurantId)
      .maybeSingle();
    if (!impressora) throw new NotFoundException('Impressora não encontrada');

    await this.supabase.client.from('order_items').update({ impressora_id: novaImpressoraId }).eq('id', itemId);

    const itensFormatados = [{
      product_name: (item as any).products?.name,
      description: (item as any).products?.description,
      quantity: item.quantity,
      observacao: item.observacao,
    }];
    const conteudo = this.formatarTicketTexto((impressora as any).setor, (item as any).orders, itensFormatados);

    if ((impressora as any).nome_sistema) {
      const { error } = await this.supabase.client.from('impressao_jobs').insert({
        restaurant_id: restaurantId,
        impressora_id: novaImpressoraId,
        conteudo: aplicarEspacoInicio(aplicarEspacoCorte(conteudo, (impressora as any).espaco_corte_linhas), (impressora as any).espaco_inicio_linhas),
      });
      if (error) throw error;
      return { ok: true, via: 'agente' };
    }

    return { ok: true, via: 'navegador', setor: (impressora as any).setor, impressora_nome: (impressora as any).nome, itens: itensFormatados };
  }

  // Alternativa ao reenvio: item preso sem setor (sem impressora configurada) que o
  // estabelecimento decide não mandar pra produção nenhuma — marca 'sem_preparo' (mesmo
  // status usado em item marcado como "não enviar" na criação, ver order_items_status_check)
  // e ele some da lista de pendências sem exigir escolher impressora.
  async dispensarItemSemSetor(itemId: number, restaurantId: number) {
    const { data: item } = await this.supabase.client
      .from('order_items')
      .select('id, status, order_id, orders(restaurant_id)')
      .eq('id', itemId)
      .maybeSingle();
    if (!item || (item as any).orders?.restaurant_id !== restaurantId) {
      throw new NotFoundException('Item não encontrado');
    }
    if (!['enviado', 'preparando'].includes(item.status)) {
      throw new BadRequestException('Item não está mais aguardando ou em preparo');
    }

    await this.supabase.client.from('order_items').update({ status: 'sem_preparo' }).eq('id', itemId);

    return { ok: true };
  }

  // Garçom não escolhe mais a forma de pagamento aqui — quem define isso é o caixa,
  // no fechamento real da comanda (só ele emite recibo e finaliza o pagamento).
  async fecharComanda(comandaId: number, garcomId: number) {
    const comanda = await this.garantirComandaDoGarcom(comandaId, garcomId);
    if (comanda.status !== 'aberta') throw new BadRequestException('Comanda já foi fechada');

    const { data: itens } = await this.supabase.client
      .from('order_items')
      .select('id, status, entregue_garcom')
      .eq('order_id', comandaId);
    if (!itens?.length) throw new BadRequestException('Comanda sem itens não pode ser fechada');

    const temItemNaoEnviado = itens.some((i) => i.status === 'pendente');
    if (temItemNaoEnviado) {
      throw new BadRequestException('Tem item ainda não enviado pra produção: envie os itens antes de fechar a comanda');
    }

    const temEntregaPendente = itens.some((i) => ['preparando', 'pronto'].includes(i.status) && !i.entregue_garcom);
    if (temEntregaPendente) {
      throw new BadRequestException('Tem item pronto sem confirmar entrega: confirme a entrega antes de fechar a comanda');
    }

    // Garçom só entrega a comanda pro caixa depois de cobrar tudo do cliente na mesa —
    // gorjeta nesse momento é só estimativa (ainda não persistida), então só dá pra
    // validar aqui o saldo dos itens; a garantia da gorjeta fica por conta do frontend.
    const { saldo } = await this.saldoDevedor(comandaId);
    if (saldo > 0.01) {
      throw new BadRequestException('Saldo devedor pendente: registre os pagamentos até zerar o saldo antes de fechar a comanda');
    }

    const { error } = await this.supabase.client
      .from('orders')
      .update({ status: 'fechada_garcom' })
      .eq('id', comandaId);
    if (error) throw error;

    if (comanda.mesa_id) {
      await this.supabase.client.from('mesas').update({ status: 'aguardando_pagamento' }).eq('id', comanda.mesa_id);
    }

    // GDOOR não é mais disparado automaticamente aqui — o dono pediu envio manual
    // (botão "Enviar para GDOOR" na comanda já paga, ver GdoorService.enviarManual),
    // depois de casos onde a prevenda automática não aparecia na tela do GDOOR.

    return { ok: true };
  }
}
