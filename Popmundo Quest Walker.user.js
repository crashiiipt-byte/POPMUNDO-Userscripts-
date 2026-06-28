// ==UserScript==
// @name         Popmundo Quest Walker
// @namespace    http://tampermonkey.net/
// @version      6.0
// @description  Automatiza quests no Popmundo: movimentos, itens, inventário, tempos de viagem e modo guia
// @author       Tu
// @match        https://*.popmundo.com/*
// @match        https://popmundo.com/*
// @grant        GM_xmlhttpRequest
// @connect      popmundo.com
// ==/UserScript==

(function () {
    'use strict';

    const STORAGE_KEY     = 'pmQuestWalker';
    const MIN_DELAY_MS    = 400;
    const MAX_DELAY_MS    = 1800;
    const TRAVEL_MARGIN_S = 20;

    // ─── Parser de guia em texto livre ───────────────────────────────────────────
    // Converte texto como:
    // "Move W-N-NW - use Submarine - 37 min to arrival"
    // numa lista de passos estruturados
    function parseGuide(raw) {
        const steps = [];

        // Divide o guia em blocos por "Move" ou "move"
        // Cada bloco pode ter: direções, use item, tempo de viagem
        const lines = raw
            .replace(/\r\n/g, '\n')
            .split(/(?=\bmove\b)/gi)  // divide antes de cada "move"
            .map(s => s.trim())
            .filter(Boolean);

        // Se não houver "Move", trata como rota simples
        if (lines.length <= 1 && !raw.toLowerCase().includes('move')) {
            return parseSimpleRoute(raw);
        }

        for (const block of lines) {
            parseBlock(block, steps);
        }

        return steps;
    }

    function parseBlock(block, steps) {
        // Remove o "Move" do início se existir
        let text = block.replace(/^\s*move\s*/i, '').trim();

        // Extrai tempo de viagem: "32 min", "37 min", "3h 02min", "1 hour 06min", "3h02min"
        const travelMatch = text.match(
            /(\d+)\s*h(?:our(?:s)?)?\s*(\d+)?\s*min(?:uto(?:s)?)?|\b(\d+)\s*min(?:uto(?:s)?)?/i
        );
        let travelMinutes = 0;
        if (travelMatch) {
            if (travelMatch[1]) {
                // Formato: Xh Ymin ou X hour Ymin
                travelMinutes = parseInt(travelMatch[1]) * 60 + parseInt(travelMatch[2] || 0);
            } else if (travelMatch[3]) {
                travelMinutes = parseInt(travelMatch[3]);
            }
            // Remove o tempo do texto para não confundir o parser
            text = text.replace(travelMatch[0], '').trim();
        }

        // Extrai "use ITEM" ou "usar ITEM" (antes ou depois das direções)
        // Suporta: use Submarine (The Ancient Mariner), use the Dark Pathway, use the Corpse
        const useMatches = [...text.matchAll(/\buse(?:r)?\s+(?:the\s+)?([^-\n,]+?)(?=\s*[-,\n]|$)/gi)];
        const itemsToUse = useMatches.map(m => m[1].trim()).filter(Boolean);

        // Remove os "use ..." do texto
        text = text.replace(/\buse(?:r)?\s+(?:the\s+)?[^-\n,]+/gi, '').trim();

        // Extrai sequência de direções: W-N-NW-NE ou W N NW NE
        const dirRegex = /\b(N|S|E|W|O|L|NE|NW|NO|SE|SW|SO)\b/gi;
        const dirs     = [...text.matchAll(dirRegex)].map(m => m[1].toUpperCase());

        // Adiciona movimentos
        for (const dir of dirs) {
            steps.push({ type: 'move', dir });
        }

        // Adiciona uso de itens (após os movimentos do bloco)
        for (const item of itemsToUse) {
            // Limpa parênteses e texto extra: "Submarine (The Ancient Mariner)" → "Submarine"
            const cleanName = item.replace(/\s*\(.*?\)\s*/g, '').trim();
            if (cleanName) steps.push({ type: 'item', name: cleanName });
        }

        // Adiciona espera de viagem (após o uso do item)
        if (travelMinutes > 0) {
            steps.push({ type: 'travel', minutes: travelMinutes });
        }
    }

    // Rota simples: "S-O-NW-usar item "x"-inventario "y""
    function parseSimpleRoute(raw) {
        const steps  = [];
        const regex  = /inventario\s+"([^"]+)"|inventario\s+'([^']+)'|usar\s+item\s+"([^"]+)"|usar\s+item\s+'([^']+)'|([A-Z]{1,2})/gi;
        let match;
        while ((match = regex.exec(raw)) !== null) {
            if      (match[1] || match[2]) steps.push({ type: 'inventory', name: (match[1]||match[2]).trim() });
            else if (match[3] || match[4]) steps.push({ type: 'item',      name: (match[3]||match[4]).trim() });
            else if (match[5])             steps.push({ type: 'move',       dir:  match[5].toUpperCase() });
        }
        return steps;
    }

    // ─── Estado persistido ────────────────────────────────────────────────────────
    function loadState() {
        try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) || null; }
        catch { return null; }
    }
    function saveState(s) { localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); }
    function clearState() { localStorage.removeItem(STORAGE_KEY); }
    function randomDelay() {
        return Math.floor(Math.random() * (MAX_DELAY_MS - MIN_DELAY_MS + 1)) + MIN_DELAY_MS;
    }

    // ─── Detetar página atual ─────────────────────────────────────────────────────
    function isCompassPage()   { return window.location.href.toLowerCase().includes('compass') || !!document.getElementById('compass'); }
    function isInventoryPage() { return window.location.href.toLowerCase().includes('/character/items/'); }

    // ─── Verificar viagem ─────────────────────────────────────────────────────────
    function checkTravelTime(charURL) {
        return new Promise((resolve) => {
            if (!charURL) { resolve(0); return; }
            GM_xmlhttpRequest({
                method: 'GET', url: charURL,
                onload(resp) {
                    const doc   = new DOMParser().parseFromString(resp.responseText, 'text/html');
                    const div   = doc.getElementById('ctl00_cphLeftColumn_ctl100_ct115_divTravelInfo');
                    const match = (div?.textContent || '').match(/aproximadamente\s+(\d+)\s+minuto/i);
                    resolve(match ? parseInt(match[1]) : 0);
                },
                onerror: () => resolve(0)
            });
        });
    }

    // ─── Movimento AJAX ───────────────────────────────────────────────────────────
    function doMove(lc) {
        return new Promise((resolve, reject) => {
            const ts  = new Date().getTime();
            const url = (typeof WS_ROOT_URL !== 'undefined' ? WS_ROOT_URL : '') + '/CompassMove';
            jQuery.ajax({
                type: 'POST', contentType: 'application/json; charset=utf-8',
                url, data: `{ "ts" : "${ts}", "l" : "${lc}" }`, dataType: 'json',
                success(msg) {
                    const r = jQuery.parseJSON(msg.d);
                    r.Success ? resolve() : reject(r.ResultText || 'Erro');
                },
                error(j) { reject('Erro de rede: ' + j.status); }
            });
        });
    }

    // ─── Encontrar elementos ──────────────────────────────────────────────────────
    function findDirectionElement(dir) {
        const MAP = { N:'North',S:'South',E:'East',W:'West',O:'West',L:'East',
                      NE:'NorthEast',NW:'NorthWest',NO:'NorthWest',
                      SE:'SouthEast',SW:'SouthWest',SO:'SouthWest' };
        const el = document.querySelector(`g#${MAP[dir]}.fe-move`);
        return (!el || el.getAttribute('display') === 'none') ? null : el;
    }

    function findMapItem(name) {
        const n = name.toLowerCase();
        // input[type=image] com title
        for (const inp of document.querySelectorAll('input[type="image"][title]'))
            if (inp.getAttribute('title').toLowerCase().includes(n)) return inp;
        // links e botões
        for (const el of document.querySelectorAll('a[href], button'))
            if ((el.textContent||'').toLowerCase().includes(n)) return el;
        return null;
    }

    function findInventoryItem(name) {
        const n = name.toLowerCase();
        for (const tr of document.querySelectorAll('tr[id*="trItemGroup"]')) {
            const link = tr.querySelector('a');
            if (link?.textContent.trim().toLowerCase().includes(n)) {
                return { btn: tr.querySelector('input[type="image"][id*="btnUse"]'), name: link.textContent.trim() };
            }
        }
        return null;
    }

    function confirmDialog() {
        return new Promise(resolve => {
            let tries = 0;
            const iv = setInterval(() => {
                const btn = Array.from(document.querySelectorAll('.ui-dialog-buttonset button, button'))
                    .find(b => b.textContent.trim().toLowerCase() === 'sim');
                if (btn) { clearInterval(iv); setTimeout(() => { btn.click(); resolve(); }, 400 + Math.random()*400); }
                if (++tries > 30) { clearInterval(iv); resolve(); }
            }, 100);
        });
    }

    function buildInventoryURL(charURL) {
        return charURL?.replace(/\/Character\/(\d+)/, '/Character/Items/$1') || null;
    }
    function buildCompassURL(charURL) {
        return charURL?.replace(/\/Character\/.*/, '/Locale/Compass') || null;
    }

    // ─── Execução ─────────────────────────────────────────────────────────────────
    async function executeNextStep(state) {
        if (state.index >= state.route.length) {
            showToast('✅ Quest concluída!', 'success');
            clearState(); updateUI(null); return;
        }

        const step  = state.route[state.index];
        const delay = randomDelay();
        const prog  = `${state.index + 1}/${state.route.length}`;

        // ── Viagem explícita no guia ──
        if (step.type === 'travel') {
            const waitMs = (step.minutes * 60 + TRAVEL_MARGIN_S) * 1000;
            showToast(`🚢 A aguardar viagem de ${step.minutes} min do guia...`, 'info');
            state.index++;
            startTravelCountdown(waitMs, state);
            return;
        }

        // ── Verifica viagem em curso (deteção automática) ──
        if (state.charURL && step.type === 'move') {
            updateStatus('A verificar viagem em curso...');
            const minutes = await checkTravelTime(state.charURL);
            if (minutes > 0) {
                const waitMs = (minutes * 60 + TRAVEL_MARGIN_S) * 1000;
                startTravelCountdown(waitMs, state);
                return;
            }
        }

        // ── Movimento ──
        if (step.type === 'move') {
            if (!isCompassPage()) {
                updateStatus('A navegar para o mapa...');
                setTimeout(() => { window.location = buildCompassURL(state.charURL) || window.location.href; }, delay);
                return;
            }
            const el = findDirectionElement(step.dir);
            if (!el) {
                showToast(`⚠️ Direção "${step.dir}" indisponível! A parar.`, 'error');
                state.running = false; saveState(state); updateUI(state); return;
            }
            updateStatus(`Passo ${prog} → Mover ${step.dir} (em ${(delay/1000).toFixed(1)}s)`);
            setTimeout(async () => {
                try {
                    jQuery(el).addClass('flashing-short');
                    await doMove(el.getAttribute('data-lc'));
                    state.index++; saveState(state);
                    window.location = window.location.href;
                } catch(err) {
                    showToast(`⚠️ Erro: ${err}`, 'error');
                    state.running = false; saveState(state); updateUI(state);
                }
            }, delay);

        // ── Item na página do mapa ──
        } else if (step.type === 'item') {
            if (!isCompassPage()) {
                setTimeout(() => { window.location = buildCompassURL(state.charURL) || window.location.href; }, delay);
                return;
            }
            const btn = findMapItem(step.name);
            if (!btn) {
                showToast(`⚠️ Item "${step.name}" não encontrado! A parar.`, 'error');
                state.running = false; saveState(state); updateUI(state); return;
            }
            updateStatus(`Passo ${prog} → Usar "${step.name}" (em ${(delay/1000).toFixed(1)}s)`);
            setTimeout(() => { state.index++; saveState(state); btn.click(); }, delay);

        // ── Item do inventário ──
        } else if (step.type === 'inventory') {
            if (!isInventoryPage()) {
                const invURL = buildInventoryURL(state.charURL);
                if (!invURL) {
                    showToast('⚠️ URL do personagem não definido!', 'error');
                    state.running = false; saveState(state); updateUI(state); return;
                }
                updateStatus(`A ir ao inventário para "${step.name}"...`);
                setTimeout(() => { window.location = invURL; }, delay);
                return;
            }
            const found = findInventoryItem(step.name);
            if (!found?.btn) {
                showToast(`⚠️ Item "${step.name}" não encontrado no inventário!`, 'error');
                state.running = false; saveState(state); updateUI(state); return;
            }
            updateStatus(`Passo ${prog} → Inventário: "${found.name}" (em ${(delay/1000).toFixed(1)}s)`);
            setTimeout(async () => {
                found.btn.click();
                await confirmDialog();
                state.index++; saveState(state);
                const compassURL = buildCompassURL(state.charURL);
                setTimeout(() => { window.location = compassURL || window.location.href; }, 600 + Math.random()*400);
            }, delay);
        }
    }

    // ─── Countdown de viagem ──────────────────────────────────────────────────────
    function startTravelCountdown(waitMs, state) {
        const endTime = state.travelEndTime || (Date.now() + waitMs);
        state.travelEndTime = endTime;
        saveState(state);
        const totalMs = waitMs;
        showToast(`🚢 Em viagem! ~${Math.ceil(waitMs/60000)} min.`, 'info');

        const iv = setInterval(() => {
            const rem  = Math.max(0, endTime - Date.now());
            const m    = Math.floor(rem / 60000);
            const s    = Math.floor((rem % 60000) / 1000);
            updateStatus(`🚢 Em viagem... faltam ${m}m ${s}s`);
            updateProgressBar(1 - rem / totalMs);
            if (rem <= 0) {
                clearInterval(iv);
                delete state.travelEndTime;
                saveState(state);
                updateStatus('Viagem concluída! A retomar...');
                window.location = window.location.href;
            }
        }, 1000);
    }

    // ─── Interface ────────────────────────────────────────────────────────────────
    function buildUI() {
        if (document.getElementById('pmQuestPanel')) return;
        const panel = document.createElement('div');
        panel.id = 'pmQuestPanel';
        panel.style.cssText = `
            position:fixed;bottom:18px;right:18px;z-index:99999;
            background:#1a1a2e;border:2px solid #e94560;border-radius:12px;
            padding:14px 16px;width:320px;font-family:'Segoe UI',sans-serif;
            font-size:13px;color:#eee;box-shadow:0 4px 24px rgba(0,0,0,0.7);
        `;
        panel.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">
                <span style="font-weight:700;font-size:15px;color:#e94560;">🗺️ Quest Walker</span>
                <button id="pmToggle" style="background:none;border:none;color:#aaa;cursor:pointer;font-size:16px;">▼</button>
            </div>
            <div id="pmBody">
                <label style="display:block;margin-bottom:3px;color:#aaa;font-size:11px;">URL DO PERSONAGEM</label>
                <input id="pmCharURL" type="text" placeholder="https://74.popmundo.com/.../Character/123456" style="
                    width:100%;box-sizing:border-box;background:#0f3460;border:1px solid #555;
                    border-radius:6px;color:#fff;padding:5px 8px;font-size:11px;margin-bottom:8px;
                "/>

                <div style="display:flex;gap:6px;margin-bottom:6px;">
                    <button id="pmModeSimple" class="pm-mode-btn pm-mode-active" style="
                        flex:1;padding:5px;border-radius:6px;border:1px solid #e94560;
                        background:#e94560;color:#fff;cursor:pointer;font-size:11px;font-weight:600;">
                        Rota simples
                    </button>
                    <button id="pmModeGuide" class="pm-mode-btn" style="
                        flex:1;padding:5px;border-radius:6px;border:1px solid #555;
                        background:transparent;color:#aaa;cursor:pointer;font-size:11px;font-weight:600;">
                        Modo Guia
                    </button>
                </div>

                <div id="pmHintSimple" style="color:#555;font-size:10px;margin-bottom:4px;line-height:1.5;">
                    S-O-SE → mover &nbsp;|&nbsp; usar item "nome" → item no mapa<br>
                    inventario "nome" → usar do inventário
                </div>
                <div id="pmHintGuide" style="color:#555;font-size:10px;margin-bottom:4px;line-height:1.5;display:none;">
                    Cola o texto do guia da quest diretamente.<br>
                    Ex: "Move W-N-NW - use Submarine - 37 min to arrival"
                </div>

                <textarea id="pmRoute" rows="4" placeholder="S-O-SE-usar item &quot;τίς.&quot;-SW" style="
                    width:100%;box-sizing:border-box;background:#0f3460;border:1px solid #e94560;
                    border-radius:6px;color:#fff;padding:6px 8px;font-size:12px;resize:vertical;
                "></textarea>

                <div id="pmPreview" style="display:none;margin-top:6px;background:#0a1628;border-radius:6px;
                    padding:6px 8px;font-size:10px;color:#aaa;max-height:80px;overflow-y:auto;"></div>

                <div style="display:flex;gap:8px;margin-top:8px;">
                    <button id="pmStart" style="
                        flex:1;background:#e94560;border:none;border-radius:6px;
                        color:#fff;padding:7px;cursor:pointer;font-weight:600;font-size:12px;">▶ Iniciar</button>
                    <button id="pmStop" style="
                        flex:1;background:#444;border:none;border-radius:6px;
                        color:#fff;padding:7px;cursor:pointer;font-weight:600;font-size:12px;">⏹ Parar</button>
                </div>
                <div id="pmStatus" style="margin-top:8px;font-size:11px;color:#aaa;min-height:16px;text-align:center;">Pronto.</div>
                <div id="pmProgress" style="margin-top:6px;background:#0f3460;border-radius:4px;height:5px;overflow:hidden;display:none;">
                    <div id="pmBar" style="height:100%;background:#e94560;width:0%;transition:width 0.3s;"></div>
                </div>
            </div>
        `;
        document.body.appendChild(panel);

        let guideMode = false;

        document.getElementById('pmToggle').onclick = () => {
            const body = document.getElementById('pmBody');
            const btn  = document.getElementById('pmToggle');
            body.style.display = body.style.display === 'none' ? '' : 'none';
            btn.textContent    = body.style.display === 'none' ? '▲' : '▼';
        };

        document.getElementById('pmModeSimple').onclick = () => {
            guideMode = false;
            document.getElementById('pmModeSimple').style.cssText += 'background:#e94560;border-color:#e94560;color:#fff;';
            document.getElementById('pmModeGuide').style.cssText  += 'background:transparent;border-color:#555;color:#aaa;';
            document.getElementById('pmHintSimple').style.display = '';
            document.getElementById('pmHintGuide').style.display  = 'none';
            document.getElementById('pmRoute').placeholder = 'S-O-SE-usar item "τίς."-SW';
            document.getElementById('pmPreview').style.display = 'none';
        };

        document.getElementById('pmModeGuide').onclick = () => {
            guideMode = true;
            document.getElementById('pmModeGuide').style.cssText  += 'background:#e94560;border-color:#e94560;color:#fff;';
            document.getElementById('pmModeSimple').style.cssText += 'background:transparent;border-color:#555;color:#aaa;';
            document.getElementById('pmHintSimple').style.display = 'none';
            document.getElementById('pmHintGuide').style.display  = '';
            document.getElementById('pmRoute').placeholder = 'Cola aqui o guia da quest...';
        };

        // Preview dos passos ao escrever no modo guia
        document.getElementById('pmRoute').addEventListener('input', () => {
            if (!guideMode) return;
            const steps   = parseGuide(document.getElementById('pmRoute').value);
            const preview = document.getElementById('pmPreview');
            if (!steps.length) { preview.style.display = 'none'; return; }
            preview.style.display = '';
            preview.innerHTML = steps.map((s, i) => {
                const icons = { move:'🧭', item:'🎒', inventory:'📦', travel:'🚢' };
                const desc  = s.type === 'move'      ? s.dir
                            : s.type === 'travel'    ? `Aguardar ${s.minutes} min`
                            : s.name;
                return `<span style="color:#e94560">${i+1}.</span> ${icons[s.type]} ${desc}`;
            }).join(' &nbsp;·&nbsp; ');
        });

        document.getElementById('pmStart').onclick = () => {
            const raw     = document.getElementById('pmRoute').value;
            const charURL = document.getElementById('pmCharURL').value.trim();
            if (!raw.trim()) { showToast('Insere uma rota ou guia primeiro!', 'error'); return; }
            const route = guideMode ? parseGuide(raw) : parseSimpleRoute(raw);
            if (!route.length) { showToast('Nenhum passo reconhecido.', 'error'); return; }
            const state = { route, index: 0, running: true, charURL: charURL || null };
            saveState(state);
            showToast(`Iniciado: ${route.length} passos`, 'success');
            updateUI(state);
            executeNextStep(state);
        };

        document.getElementById('pmStop').onclick = () => {
            clearState();
            showToast('Rota cancelada.', 'error');
            updateUI(null);
        };
    }

    function updateStatus(msg) {
        const el = document.getElementById('pmStatus');
        if (el) el.textContent = msg;
    }
    function updateProgressBar(f) {
        const bar  = document.getElementById('pmBar');
        const prog = document.getElementById('pmProgress');
        if (bar)  bar.style.width = Math.round(f * 100) + '%';
        if (prog) prog.style.display = 'block';
    }
    function updateUI(state) {
        const bar   = document.getElementById('pmBar');
        const prog  = document.getElementById('pmProgress');
        const ta    = document.getElementById('pmRoute');
        const curl  = document.getElementById('pmCharURL');
        if (!state) {
            if (bar)  bar.style.width = '0%';
            if (prog) prog.style.display = 'none';
            updateStatus('Pronto.'); return;
        }
        updateProgressBar(state.index / state.route.length);
        updateStatus(`Passo ${state.index}/${state.route.length} — ${Math.round(state.index/state.route.length*100)}% completo`);
        if (ta && !ta.value) {
            ta.value = state.route.map(s =>
                s.type === 'move'      ? s.dir :
                s.type === 'travel'    ? `[viagem ${s.minutes}min]` :
                s.type === 'item'      ? `usar item "${s.name}"` :
                                         `inventario "${s.name}"`
            ).join(' · ');
        }
        if (curl && !curl.value && state.charURL) curl.value = state.charURL;
    }
    function showToast(msg, type = 'info') {
        const bg = type === 'success' ? '#1b5e20' : type === 'error' ? '#b71c1c' : '#0f3460';
        const t  = document.createElement('div');
        t.style.cssText = `position:fixed;bottom:90px;right:18px;z-index:99999;
            background:${bg};color:#fff;padding:8px 14px;border-radius:8px;
            font-family:'Segoe UI',sans-serif;font-size:12px;
            box-shadow:0 2px 10px rgba(0,0,0,0.5);pointer-events:none;max-width:280px;`;
        t.textContent = msg;
        document.body.appendChild(t);
        setTimeout(() => t.remove(), 4000);
    }

    // ─── Init ─────────────────────────────────────────────────────────────────────
    function init() {
        buildUI();
        const state = loadState();
        if (state && state.running) {
            updateUI(state);
            const extra = Math.floor(Math.random() * 1000) + 800;
            if (state.travelEndTime) {
                const rem = Math.max(0, state.travelEndTime - Date.now());
                if (rem <= 0) { delete state.travelEndTime; saveState(state); setTimeout(() => executeNextStep(state), extra); }
                else startTravelCountdown(rem, state);
            } else {
                setTimeout(() => executeNextStep(state), extra);
            }
        }
    }

    function waitForJQuery(cb) {
        if (typeof jQuery !== 'undefined') { cb(); return; }
        setTimeout(() => waitForJQuery(cb), 200);
    }

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => waitForJQuery(init));
    else waitForJQuery(init);

})();