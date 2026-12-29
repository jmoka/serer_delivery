import {
  Body, Controller, Delete, Get, Param, ParseIntPipe,
  Patch, Post, Put, Query, Req, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { RestauranteService } from './restaurante.service';
import { RestaurantOwnerGuard } from '../auth/restaurant-owner.guard';
import { SalaoService } from '../salao/salao.service';
import { TelegramService } from '../telegram/telegram.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';

@Controller('restaurante')
@UseGuards(RestaurantOwnerGuard)
export class RestauranteController {
  constructor(
    private service: RestauranteService,
    private salaoService: SalaoService,
    private telegram: TelegramService,
    private whatsapp: WhatsappService,
  ) {}

  // Notificações via Telegram do próprio estabelecimento (pedido novo etc.) —
  // vínculo por deep-link, opt-in, mesmo padrão já usado por cliente/motoboy.
  @Post('minha-empresa/telegram/link')
  gerarLinkTelegram(@Req() req: any) {
    return this.telegram.gerarLinkEstabelecimento(req.restaurantId);
  }

  @Get('minha-empresa/telegram/status')
  statusTelegram(@Req() req: any) {
    return this.telegram.statusEstabelecimento(req.restaurantId);
  }

  @Post('minha-empresa/whatsapp/link')
  gerarLinkWhatsapp(@Req() req: any) {
    return this.whatsapp.gerarLinkEstabelecimento(req.restaurantId);
  }

  @Get('minha-empresa/whatsapp/status')
  statusWhatsapp(@Req() req: any) {
    return this.whatsapp.statusEstabelecimento(req.restaurantId);
  }

  @Get('minha-empresa')
  minhaEmpresa(@Req() req: any) {
    return this.service.minhaEmpresa(req.userId);
  }

  @Patch('minha-empresa')
  updateEmpresa(@Req() req: any, @Body() body: any) {
    return this.service.updateEmpresa(req.restaurantId, body);
  }

  @Patch('minha-empresa/localizacao')
  atualizarLocalizacaoManual(@Req() req: any, @Body() body: { lat: number; lng: number }) {
    return this.service.atualizarLocalizacaoManual(req.restaurantId, body.lat, body.lng);
  }

  @Patch('dominio')
  atualizarDominio(@Req() req: any, @Body() body: { custom_domain?: string | null }) {
    return this.service.atualizarDominio(req.restaurantId, body.custom_domain);
  }

  @Patch('dominio/solicitar')
  solicitarRevisaoDominio(@Req() req: any) {
    return this.service.solicitarRevisaoDominio(req.restaurantId);
  }

  @Get('entregas')
  listarEntregas(@Req() req: any, @Query() query: any) {
    return this.service.listarEntregas(req.restaurantId, query);
  }

  @Get('pedidos/novos/count')
  contarPedidosNovos(@Req() req: any) {
    return this.service.contarPedidosNovos(req.restaurantId);
  }

  @Get('pedidos')
  meusPedidos(
    @Req() req: any,
    @Query('status') status?: string,
    @Query('limite') limite?: string,
  ) {
    return this.service.meusPedidos(req.restaurantId, {
      status,
      limite: limite ? parseInt(limite) : undefined,
    });
  }

  @Patch('pedidos/:id/status')
  atualizarStatus(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { status: string },
    @Req() req: any,
  ) {
    return this.service.atualizarStatusPedido(id, req.restaurantId, body.status);
  }

  @Patch('pedidos/:id/marcar-pago')
  marcarPago(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.marcarPedidoPago(id, req.restaurantId);
  }

  @Patch('pedidos/:id/entregar-proprio')
  entregarProprio(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { entrega_pagamento?: { metodo: string; dinheiro?: number; pix?: number } },
    @Req() req: any,
  ) {
    return this.service.entregarPedidoProprio(id, req.restaurantId, body?.entrega_pagamento);
  }

  @Patch('pedidos/:id/cancelar')
  cancelarPedido(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { motivo: string },
    @Req() req: any,
  ) {
    return this.service.cancelarPedidoAdmin(req.restaurantId, id, body.motivo);
  }

  @Patch('pedidos/:id/frete-gratis')
  setFreteGratis(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: any,
  ) {
    return this.service.setFreteGratis(req.restaurantId, id);
  }

  @Patch('pedidos/:id/troco')
  setTrocoPara(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { troco_para: number },
    @Req() req: any,
  ) {
    return this.service.setTrocoPara(req.restaurantId, id, body.troco_para);
  }

  @Get('produtos')
  meusProdutos(@Req() req: any) {
    return this.service.meusProdutos(req.restaurantId);
  }

  @Post('produtos')
  criarProduto(@Req() req: any, @Body() body: any) {
    return this.service.criarProduto(req.restaurantId, body);
  }

  @Post('produtos/importar')
  importarProdutos(@Req() req: any, @Body() body: { produtos: any[] }) {
    return this.service.importarProdutos(req.restaurantId, body?.produtos);
  }

  @Patch('produtos/:id')
  editarProduto(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @Req() req: any,
  ) {
    return this.service.editarProduto(id, req.restaurantId, body);
  }

  @Delete('produtos/:id')
  deletarProduto(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: any,
  ) {
    return this.service.deletarProduto(id, req.restaurantId);
  }

  @Patch('produtos/:id/toggle')
  toggleProduto(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { ativo: boolean },
    @Req() req: any,
  ) {
    return this.service.toggleProduto(id, req.restaurantId, body.ativo);
  }

  @Get('categorias')
  minhasCategorias(@Req() req: any) {
    return this.service.minhasCategorias(req.restaurantId);
  }

  @Post('categorias')
  criarCategoria(@Req() req: any, @Body() body: { name: string; kind?: 'categoria' | 'grupo' }) {
    return this.service.criarCategoria(req.restaurantId, body);
  }

  @Delete('categorias/:id')
  deletarCategoria(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.deletarCategoria(id, req.restaurantId);
  }

  @Patch('categorias/:id')
  editarCategoria(@Param('id', ParseIntPipe) id: number, @Body('name') name: string, @Req() req: any) {
    return this.service.editarCategoria(id, req.restaurantId, name);
  }

  @Get('categorias/observacoes')
  observacoesCategorias(@Req() req: any) {
    return this.service.observacoesCategorias(req.restaurantId);
  }

  @Put('categorias/:id/observacao')
  salvarObservacaoCategoria(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { observacao: string },
    @Req() req: any,
  ) {
    return this.service.salvarObservacaoCategoria(req.restaurantId, id, body.observacao ?? '');
  }

  @Get('adicionais')
  listarAdicionais(@Req() req: any) {
    return this.service.listarAdicionais(req.restaurantId);
  }

  @Post('adicionais')
  criarAdicional(@Req() req: any, @Body() body: { name: string; price: number }) {
    return this.service.criarAdicional(req.restaurantId, body);
  }

  @Patch('adicionais/:id')
  editarAdicional(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { name?: string; price?: number; is_active?: boolean },
    @Req() req: any,
  ) {
    return this.service.editarAdicional(id, req.restaurantId, body);
  }

  @Delete('adicionais/:id')
  removerAdicional(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.removerAdicional(id, req.restaurantId);
  }

  @Get('clientes')
  listarClientes(
    @Req() req: any,
    @Query('busca') busca?: string,
    @Query('limite') limite?: string,
  ) {
    return this.service.listarClientes(req.restaurantId, {
      busca,
      limite: limite ? parseInt(limite) : undefined,
    });
  }

  @Post('clientes')
  criarCliente(@Req() req: any, @Body() body: any) {
    return this.service.criarCliente(req.restaurantId, body);
  }

  @Patch('clientes/:id')
  atualizarCliente(
    @Param('id', ParseIntPipe) id: number,
    @Body() body: any,
    @Req() req: any,
  ) {
    return this.service.atualizarCliente(id, req.restaurantId, body);
  }

  @Get('clientes/:id')
  detalheCliente(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.detalheCliente(id, req.restaurantId);
  }

  @Get('aparencia')
  getAparencia(@Req() req: any) {
    return this.service.getAparencia(req.restaurantId);
  }

  @Patch('aparencia')
  updateAparencia(@Req() req: any, @Body() body: any) {
    return this.service.updateAparencia(req.restaurantId, body);
  }

  @Get('cardapio-impresso/config')
  getCardapioImpressoConfig(@Req() req: any) {
    return this.service.getCardapioImpressoConfig(req.restaurantId);
  }

  @Patch('cardapio-impresso/config')
  updateCardapioImpressoConfig(@Req() req: any, @Body() body: any) {
    return this.service.updateCardapioImpressoConfig(req.restaurantId, body);
  }

  @Get('config')
  getConfig(@Req() req: any) {
    return this.service.getConfig(req.restaurantId);
  }

  @Patch('config')
  updateConfig(@Req() req: any, @Body() body: any) {
    return this.service.updateConfig(req.restaurantId, body);
  }

  @Patch('status')
  toggleStatus(@Req() req: any, @Body() body: { aberto: boolean }) {
    return this.service.toggleStatus(req.restaurantId, body.aberto);
  }

  @Get('caixa')
  getCaixa(@Req() req: any) {
    return this.service.getCaixa(req.restaurantId);
  }

  @Post('caixa/abrir')
  abrirCaixa(@Req() req: any, @Body() body: { nome_operador: string; valor_inicial?: number }) {
    return this.service.abrirCaixa(req.restaurantId, body);
  }

  @Post('caixa/fechar')
  fecharCaixa(@Req() req: any, @Body() body: { dinheiro_contado?: number }) {
    return this.service.fecharCaixa(req.restaurantId, body);
  }

  @Post('caixa/:id/conferencia')
  aprovarConferencia(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.aprovarConferencia(req.restaurantId, id);
  }

  @Post('caixa/fechar-e-transferir')
  fecharComTransferencia(@Req() req: any, @Body() body: { nome_operador: string; valor_inicial?: number }) {
    return this.service.fecharComTransferencia(req.restaurantId, body);
  }

  @Get('caixa/historico')
  getCaixaHistorico(@Req() req: any) {
    return this.service.getCaixaHistorico(req.restaurantId);
  }

  // Preview do que vai aparecer/travar o fechamento — chamado assim que o dono clica
  // em "Fechar Caixa", antes de qualquer tentativa, pra já mostrar tudo de uma vez.
  @Get('caixa/situacao-fechamento')
  situacaoFechamentoCaixa(@Req() req: any) {
    return this.service.situacaoFechamento(req.restaurantId);
  }

  @Get('caixa/:id')
  getCaixaDetalhe(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.getCaixaDetalhe(req.restaurantId, id);
  }

  @Post('caixa/saida')
  adicionarSaida(@Req() req: any, @Body() body: { descricao: string; valor: number; meio?: string }) {
    return this.service.adicionarSaida(req.restaurantId, body);
  }

  @Delete('caixa/saida/:index')
  estornarSaida(@Param('index', ParseIntPipe) index: number, @Req() req: any) {
    return this.service.estornarSaida(req.restaurantId, index);
  }

  @Post('caixa/entrada')
  adicionarEntrada(@Req() req: any, @Body() body: { descricao: string; valor: number; meio?: string }) {
    return this.service.adicionarEntrada(req.restaurantId, body);
  }

  @Get('pedidos/:id/detalhe')
  buscarPedidoDetalhe(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.buscarPedidoDoRestaurante(req.restaurantId, id);
  }

  @Get('cozinha')
  cozinha(@Req() req: any) {
    return this.service.getCozinha(req.restaurantId);
  }

  @Patch('renovar-token-cozinha')
  renovarTokenCozinha(@Req() req: any) {
    return this.service.renovarTokenCozinha(req.restaurantId);
  }

  // KDS por setor (bar/copa/salgados...) acessado direto pelo dono logado — sem link/token
  // separado, mesmo padrão de acesso da tela de cozinha (ver GET /cozinha acima).
  @Get('kds')
  kdsItens(@Query('impressora_id', ParseIntPipe) impressoraId: number, @Req() req: any) {
    return this.service.getKdsSetor(req.restaurantId, impressoraId);
  }

  @Get('kds/canceladas')
  kdsCanceladas(@Query('impressora_id', ParseIntPipe) impressoraId: number, @Req() req: any) {
    return this.service.getKdsSetorCanceladas(req.restaurantId, impressoraId);
  }

  // Itens enviados sem impressora configurada no produto — ficam invisíveis nas telas de
  // setor normais (todas exigem impressora_id). Estabelecimento resgata daqui.
  @Get('kds/sem-impressora')
  kdsSemImpressora(@Req() req: any) {
    return this.service.getKdsSemImpressora(req.restaurantId);
  }

  @Patch('kds/itens/:id/pronto')
  kdsMarcarPronto(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.marcarItemPronto(id, req.restaurantId);
  }

  @Patch('kds/itens/:id/iniciar-preparo')
  kdsIniciarPreparo(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.iniciarPreparoItem(id, req.restaurantId);
  }

  @Patch('kds/itens/:id/entregar-garcom')
  kdsEntregarGarcom(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.confirmarEntregaGarcom(id, req.restaurantId);
  }

  @Patch('kds/itens/:id/voltar')
  kdsVoltar(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.voltarStatusItem(id, req.restaurantId);
  }

  @Patch('kds/itens/:id/cancelar')
  kdsCancelar(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.cancelarItem(id, req.restaurantId);
  }

  @Patch('kds/itens/:id/mover')
  kdsMover(@Param('id', ParseIntPipe) id: number, @Body('direcao') direcao: 'cima' | 'baixo', @Req() req: any) {
    return this.service.moverPosicaoItem(id, req.restaurantId, direcao);
  }

  @Post('kds/itens/:id/reimprimir')
  kdsReimprimir(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.salaoService.reimprimirItem(id, req.restaurantId);
  }

  @Patch('kds/itens/:id/reenviar')
  kdsReenviar(@Param('id', ParseIntPipe) id: number, @Body('impressora_id') impressoraId: number, @Req() req: any) {
    return this.salaoService.reenviarItemParaSetor(id, req.restaurantId, impressoraId);
  }

  @Patch('kds/itens/:id/dispensar')
  kdsDispensar(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.salaoService.dispensarItemSemSetor(id, req.restaurantId);
  }

  @Post('storage/setup')
  setupStorage() {
    return this.service.setupStorage();
  }

  @Post('storage/upload')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024 } }))
  uploadImage(
    @UploadedFile() file: Express.Multer.File,
    @Query('folder') folder = 'geral',
  ) {
    return this.service.uploadImage(folder, file);
  }

  @Get('relatorio')
  relatorio(
    @Req() req: any,
    @Query('de') de: string,
    @Query('ate') ate: string,
  ) {
    return this.service.getRelatorio(req.restaurantId, de, ate);
  }

  @Get('relatorio/fretes')
  relatorioFretes(
    @Req() req: any,
    @Query('periodo') periodo: string = 'hoje',
  ) {
    return this.service.relatorioFretes(req.restaurantId, periodo as any);
  }

  @Get('relatorio/garcom')
  relatorioGarcom(
    @Req() req: any,
    @Query('de') de: string,
    @Query('ate') ate: string,
  ) {
    return this.service.getRelatorioGarcom(req.restaurantId, de, ate);
  }

  @Post('relatorio/garcom/:garcomId/repasse')
  registrarRepasseGarcom(
    @Req() req: any,
    @Param('garcomId', ParseIntPipe) garcomId: number,
    @Body() body: {
      de: string; ate: string; valor_gorjeta: number; valor_comissao: number;
      valor_dinheiro?: number; valor_pix?: number;
    },
  ) {
    return this.service.registrarRepasseGarcom(req.restaurantId, garcomId, body);
  }

  @Delete('relatorio/garcom/repasse/:repasseId')
  estornarRepasseGarcom(@Req() req: any, @Param('repasseId', ParseIntPipe) repasseId: number) {
    return this.service.estornarRepasseGarcom(req.restaurantId, repasseId);
  }

  @Get('relatorio/motoboy')
  relatorioMotoboy(
    @Req() req: any,
    @Query('de') de: string,
    @Query('ate') ate: string,
  ) {
    return this.service.getRelatorioMotoboy(req.restaurantId, de, ate);
  }

  @Post('relatorio/motoboy/:motoboyId/repasse')
  registrarRepasseMotoboy(
    @Req() req: any,
    @Param('motoboyId', ParseIntPipe) motoboyId: number,
    @Body() body: {
      de: string; ate: string; valor_comissao: number;
      valor_dinheiro?: number; valor_pix?: number;
    },
  ) {
    return this.service.registrarRepasseMotoboy(req.restaurantId, motoboyId, body);
  }

  @Delete('relatorio/motoboy/repasse/:repasseId')
  estornarRepasseMotoboy(@Req() req: any, @Param('repasseId', ParseIntPipe) repasseId: number) {
    return this.service.estornarRepasseMotoboy(req.restaurantId, repasseId);
  }

  @Get('relatorio/produtos')
  relatorioProdutos(
    @Req() req: any,
    @Query('de') de: string,
    @Query('ate') ate: string,
  ) {
    return this.service.getRelatorioProdutos(req.restaurantId, de, ate);
  }

  @Get('relatorio/custo-lucro')
  relatorioCustoLucro(
    @Req() req: any,
    @Query('de') de: string,
    @Query('ate') ate: string,
  ) {
    return this.service.getRelatorioCustoLucro(req.restaurantId, de, ate);
  }

  // ── Combos ──────────────────────────────────────────────────────────────────

  @Get('combos')
  meusCombos(@Req() req: any) {
    return this.service.meusCombos(req.restaurantId);
  }

  @Get('combos/:id')
  getComboDetalhe(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.getComboDetalhe(id, req.restaurantId);
  }

  @Post('combos')
  criarCombo(@Req() req: any, @Body() body: any) {
    return this.service.criarCombo(req.restaurantId, body);
  }

  @Patch('combos/:id')
  editarCombo(@Param('id', ParseIntPipe) id: number, @Req() req: any, @Body() body: any) {
    return this.service.editarCombo(id, req.restaurantId, body);
  }

  @Delete('combos/:id')
  deletarCombo(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    return this.service.deletarCombo(id, req.restaurantId);
  }
}
