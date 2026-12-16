/*
 * SaaS Theme - Dual Sidebar + User Menu
 *
 * Architecture:
 *   [Workspace Rail 56px] [Sidebar Panel ~220px] [Main Content]
 *
 * The rail shows workspace icons from frappe.boot.desktop_icons.
 * Clicking an icon switches the sidebar panel to that workspace.
 * Rail only shows when the sidebar panel is also visible.
 */

$(document).ready(function () {
	if (!frappe.boot.setup_complete) return;

	frappe.after_ajax(function () {
		saas_theme.sidebar.init();
		saas_theme.attachments.init();
		saas_theme.sidebar.patch_make_sidebar_for_sync_collapse();
		saas_theme.sidebar.collapse_sidebar_children();
		saas_theme.sidebar.observe_sidebar_rebuilds();
	});

	// Re-init on sidebar_setup in case frappe.after_ajax fired too early
	$(document).on("sidebar_setup", function () {
		if (!saas_theme.sidebar._listeners_bound) {
			saas_theme.sidebar.init();
		}
		saas_theme.sidebar.setup_user_menu();
		saas_theme.sidebar.patch_make_sidebar_for_sync_collapse();
		saas_theme.sidebar.collapse_sidebar_children();
		saas_theme.sidebar.observe_sidebar_rebuilds();
	});
});

/*
 * Collapsed-by-default, for good: core (apps/frappe/frappe/public/js/frappe/
 * views/workspace/workspace.js) starts every `.sidebar-child-item.nested-
 * container` hidden (append_item) and only ever unhides the ONE container
 * that directly wraps the active page (append_item's is_current_page check,
 * and update_selected_sidebar on an in-app workspace switch) — one level,
 * not a chain. When the active page sits two or more levels deep (e.g. an
 * item under Settings, which is itself under the PR workspace), core leaves
 * every other container as the build left it, and when the active "page" is
 * the top-level workspace entry itself (e.g. PR), core unhides nothing at
 * all, since that entry has no `.sidebar-child-item` parent to unhide.
 *
 * Earlier attempts here tried to patch those two core methods directly (to
 * either blanket re-hide whatever core just opened, or avoid an async
 * MutationObserver race). Blanket re-hiding over-corrected: it also hid the
 * active workspace's own direct children (e.g. PR's Dashboard/Members/
 * Events), which should always be visible as baseline navigation, not a
 * "sub" branch. The actual CSS `.hidden` rule (apps/frappe/frappe/public/
 * css/bootstrap.css) is plain `display:none !important`, scoped per element
 * with no cascade-reveal side effect, so there is no CSS explanation for a
 * deeper branch opening on its own — it was always this JS logic.
 *
 * Fixed version: collapse_sidebar_children() below recomputes, from the
 * live DOM, exactly which containers should be open — the active
 * workspace's own direct children (always, since that's just "showing the
 * workspace"), plus the exact ancestor chain down to the true selected leaf
 * page when it's nested deeper than that — and force-hides every other
 * nested-container regardless of depth or any stale/previous click state.
 */

frappe.provide("saas_theme.sidebar");
frappe.provide("saas_theme.attachments");

/*
 * The visible "jump"/"flash of wrong state" on every nav-to-nav sidebar
 * switch (and the related "all sub-items open instead of collapsed" bug)
 * both came from the SAME root cause: core's make_sidebar() (apps/frappe/
 * frappe/public/js/frappe/views/workspace/workspace.js) rebuilds the whole
 * sidebar tree SYNCHRONOUSLY, in one call, every time a nav item is clicked
 * (it's called from 5 different sites in that file) -- but
 * collapse_sidebar_children() below, which decides what should actually
 * stay open, only ever ran asynchronously afterward: from a MutationObserver
 * callback debounced onto the next requestAnimationFrame, or a 500ms poll.
 * The browser paints core's freshly-built DOM (whatever expand/collapse
 * state make_sidebar() itself left it in) BEFORE that next frame, so the
 * user visibly sees that intermediate, uncorrected state for one frame,
 * then sees it change again once our pass finally runs a moment later --
 * that's the "jump".
 *
 * Fix: patch make_sidebar() itself to call collapse_sidebar_children()
 * synchronously, in the exact same JS task, immediately after core finishes
 * building the tree and before control returns to the browser's event loop.
 * There is then no intervening paint between "core's raw build" and "our
 * corrected, collapsed state" -- the first (and only) frame the user sees
 * already has the final layout. The async MutationObserver/poll paths in
 * observe_sidebar_rebuilds() stay in place as a safety net for the other
 * cases they were built for (a late-arriving async widget re-render that
 * doesn't go through make_sidebar() at all), but they're no longer what the
 * ordinary nav-click path depends on for a glitch-free transition.
 */
saas_theme.sidebar = {
	// Idempotent: safe to call from every init path below, even though
	// `frappe.views.Workspace` may not exist yet the first few times (e.g.
	// if this script's own DOM-ready handler fires before the Workspaces
	// view class is defined) -- each call is a cheap no-op once the real
	// patch has landed.
	patch_make_sidebar_for_sync_collapse() {
		if (!frappe.views || !frappe.views.Workspace) return;
		const proto = frappe.views.Workspace.prototype;
		if (proto._saas_theme_sync_collapse_patched) return;
		proto._saas_theme_sync_collapse_patched = true;

		const original_make_sidebar = proto.make_sidebar;
		proto.make_sidebar = function (...args) {
			const result = original_make_sidebar.apply(this, args);
			saas_theme.sidebar.collapse_sidebar_children();
			return result;
		};
	},

	rail_built: false,

	// Keys (see get_child_container_key()) of sidebar entries whose OWN
	// nested-container of sub-pages the user has manually expanded by
	// clicking its drop-icon chevron (e.g. "Members" revealing "Add Member" /
	// "Member Data Upload" beneath it). collapse_sidebar_children() runs on
	// every DOM mutation and on a 500ms poll (see observe_sidebar_rebuilds()),
	// and — until this set existed — unconditionally re-collapsed every
	// nested-container it didn't already know should stay open: it only ever
	// accounted for the active workspace's own direct children and the
	// ancestor chain up to the selected leaf, never a leaf's OWN descendants.
	// Core's drop-icon click handler (add_drop_icon() in workspace.js) just
	// toggles that container's `hidden` class directly with no persisted
	// state of its own, so the very next observer/poll tick silently
	// reverted it — the chevron opened the menu for a single frame and then
	// snapped shut, which is why clicking it looked completely broken.
	//
	// Scope: this set is only ever meant to remember what's open DURING one
	// continuous visit to a given top-level workspace (e.g. toggling "Settings"
	// open while browsing PR's own children). It must NOT survive leaving that
	// workspace and coming back later in the same desk session — without a
	// reset, every chevron ever clicked across the whole session stays in this
	// set forever (it's a plain in-memory Set with no expiry), so after enough
	// back-and-forth testing, re-opening PR later shows EVERY branch anyone
	// ever expanded, not just what's relevant now. _last_manual_root (below)
	// is compared against the current root in collapse_sidebar_children(),
	// and the set is cleared the moment that root changes -- i.e. every fresh
	// arrival at a workspace starts fully collapsed, while chevron state still
	// persists correctly for as long as you stay within that one workspace.
	_manually_opened: new Set(),
	_last_manual_root: null,
	// Edge-trigger flag for the "opening the top-level workspace entry itself
	// always starts fully collapsed" fix below — see its own comment in
	// collapse_sidebar_children().
	_was_at_root_entry: false,
	// item-names of top-level entries (e.g. "PR") whose submenu the user has
	// collapsed, either by clicking the entry again while already on its page
	// or via its own chevron. collapse_sidebar_children() otherwise always
	// reveals the active workspace's direct children, which made a top-level
	// submenu impossible to close. Cleared whenever the active root changes or
	// the user arrives at the root entry afresh, so every arrival starts open.
	_collapsed_roots: new Set(),

	get_current_root_name($section) {
		const $selected = $section.find(".sidebar-item-container .selected").first();
		if ($selected.length) {
			const $own_container = $selected.closest(".sidebar-item-container");
			const $ancestors = $own_container.parents(".sidebar-item-container");
			const $root = $ancestors.length ? $ancestors.last() : $own_container;
			const name = $root.attr("item-name");
			if (name) return name;
		}
		return this._last_clicked_root_name || null;
	},

	init() {
		// Single-sidebar design: the native workspace sidebar (.layout-side-section)
		// already renders each workspace's icon + label, so the separate icon-only
		// rail this used to build alongside it was pure duplication — and it went
		// out of sync with the native panel's own visibility (the rail disappearing
		// on list views while the native panel stayed). Rail construction is
		// disabled below; only sidebar-content-recovery and the user menu remain.
		this.setup_user_menu();
		if (!this._listeners_bound) {
			this.listen_for_changes();
			this.observe_sidebar_rebuilds();
			this._listeners_bound = true;
		}
	},

	/* ============================================
	   WORKSPACE RAIL
	   ============================================ */

	build_workspace_rail() {
		if (this.rail_built) return;

		const workspaces = this.get_workspaces();
		if (!workspaces.length) return;

		let icons_html = "";
		workspaces.forEach((ws) => {
			const icon_content = this.get_icon_for_workspace(ws);
			const escaped_label = frappe.utils.escape_html(ws.label);
			icons_html += `
				<div class="st-rail-item"
					data-workspace="${escaped_label}">
					<div class="st-rail-icon">
						${icon_content}
					</div>
					<span class="st-rail-label">${escaped_label}</span>
					<span class="st-rail-tooltip">${escaped_label}</span>
				</div>`;
		});

		const search_svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>`;
		const chevrons_svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 17 5-5-5-5"/><path d="m13 17 5-5-5-5"/></svg>`;

		this.$rail = $(`
			<div class="st-workspace-rail">
				<div class="st-rail-search">
					<div class="st-rail-search-btn" title="${__("Search workspaces")}">
						${search_svg}
					</div>
					<div class="st-rail-search-box">
						${search_svg}
						<input type="text" placeholder="${__("Search")}" spellcheck="false">
						<span class="st-rail-search-clear" title="${__("Clear")}">&times;</span>
					</div>
				</div>
				<div class="st-rail-top">
					${icons_html}
				</div>
				<div class="st-rail-empty">${__("No workspaces found")}</div>
				<div class="st-rail-bottom">
					<div class="st-rail-toggle" title="${__("Expand / collapse")}">
						${chevrons_svg}
					</div>
				</div>
				<div class="st-rail-resizer"></div>
			</div>
		`);

		$(".layout-side-section").before(this.$rail);

		// Click handler
		this.$rail.find(".st-rail-item").on("click", function () {
			const ws_name = $(this).data("workspace");
			saas_theme.sidebar.switch_workspace(ws_name);
		});

		// Tooltips — move to body and position with JS
		this.$rail.find(".st-rail-tooltip").each(function () {
			$(this).appendTo("body");
		});

		this.$rail.find(".st-rail-item").on("mouseenter", function () {
			// Labels are visible in expanded mode — no tooltip needed
			if (document.body.classList.contains("st-rail-expanded")) return;

			const label = $(this).data("workspace");
			const $tip = $("body > .st-rail-tooltip").filter(function () {
				return $(this).text().trim() === label;
			});
			if (!$tip.length) return;

			const rect = this.getBoundingClientRect();
			$tip.css({
				top: rect.top + rect.height / 2 - $tip.outerHeight() / 2,
				left: rect.right + 10,
			}).addClass("visible");
		}).on("mouseleave", function () {
			$("body > .st-rail-tooltip").removeClass("visible");
		});

		this.setup_rail_search();
		this.setup_rail_toggle();
		this.setup_rail_resizer();

		this.rail_built = true;
		this.update_rail_active();
	},

	/* ============================================
	   RAIL EXPAND / COLLAPSE + SEARCH
	   ============================================ */

	restore_rail_state() {
		let expanded = false;
		try {
			expanded = localStorage.getItem("st_rail_expanded") === "1";
		} catch (e) {
			// localStorage unavailable — stay collapsed
		}
		$("body").toggleClass("st-rail-expanded", expanded);
	},

	set_rail_expanded(expanded) {
		$("body").toggleClass("st-rail-expanded", !!expanded);
		try {
			localStorage.setItem("st_rail_expanded", expanded ? "1" : "0");
		} catch (e) {
			// non-persistent, still works for the session
		}
		$("body > .st-rail-tooltip").removeClass("visible");
		if (!expanded && this.$rail) {
			// Collapsing hides the search box — drop any active filter with it
			this.$rail.find(".st-rail-search-box input").val("");
			this.filter_rail("");
		}
	},

	setup_rail_toggle() {
		const me = this;
		this.$rail.find(".st-rail-toggle").on("click", () => {
			me.set_rail_expanded(!$("body").hasClass("st-rail-expanded"));
		});
	},

	setup_rail_search() {
		const me = this;
		const $input = this.$rail.find(".st-rail-search-box input");

		// Collapsed mode: the search icon expands the rail and focuses the input
		this.$rail.find(".st-rail-search-btn").on("click", () => {
			me.set_rail_expanded(true);
			setTimeout(() => $input.trigger("focus"), 220);
		});

		$input.on("input", () => me.filter_rail($input.val()));

		$input.on("keydown", (e) => {
			if (e.key === "Escape") {
				$input.val("");
				me.filter_rail("");
				$input.trigger("blur");
			} else if (e.key === "Enter") {
				const $first = me.$rail.find(".st-rail-item:not(.st-rail-hidden)").first();
				if ($first.length) $first.trigger("click");
			}
		});

		this.$rail.find(".st-rail-search-clear").on("click", () => {
			$input.val("");
			me.filter_rail("");
			$input.trigger("focus");
		});
	},

	filter_rail(query) {
		if (!this.$rail) return;
		const q = (query || "").toLowerCase().trim();
		let visible = 0;

		this.$rail.find(".st-rail-item").each(function () {
			const ws = String($(this).data("workspace") || "").toLowerCase();
			const match = !q || ws.includes(q);
			$(this).toggleClass("st-rail-hidden", !match);
			if (match) visible++;
		});

		this.$rail.toggleClass("st-filtering", !!q);
		this.$rail.find(".st-rail-empty").toggleClass("visible", !!q && visible === 0);
	},

	setup_rail_resizer() {
		const me = this;
		const rail = this.$rail[0];
		const MIN = 60;
		const MAX = 184;

		this.$rail.find(".st-rail-resizer").on("mousedown", function (e) {
			e.preventDefault();
			const start_x = e.clientX;
			const start_w = rail.getBoundingClientRect().width;
			$("body").addClass("st-rail-resizing");

			const on_move = (ev) => {
				const w = Math.min(MAX, Math.max(MIN, start_w + (ev.clientX - start_x)));
				rail.style.width = w + "px";
				rail.style.minWidth = w + "px";
			};

			const on_up = () => {
				$(document).off("mousemove", on_move).off("mouseup", on_up);
				$("body").removeClass("st-rail-resizing");
				const w = rail.getBoundingClientRect().width;
				rail.style.width = "";
				rail.style.minWidth = "";
				// Snap to the nearest state
				me.set_rail_expanded(w > (MIN + MAX) / 2);
			};

			$(document).on("mousemove", on_move).on("mouseup", on_up);
		});
	},

	get_workspaces() {
		const workspaces = frappe.boot.allowed_workspaces || [];

		return workspaces.filter((ws) => {
			return (
				ws.is_hidden !== 1 &&
				(!ws.parent_page || ws.parent_page === "") &&
				(ws.public === 1 || ws.for_user === frappe.session.user)
			);
		});
	},

	get_icon_for_workspace(ws) {
		if (ws.icon) {
			return frappe.utils.icon(ws.icon, "md", "", "", "", true);
		}

		const letter = (ws.label || ws.name || "?").charAt(0).toUpperCase();
		return `<span class="st-rail-initials">${letter}</span>`;
	},

	switch_workspace(workspace_name) {
		if (!workspace_name) return;
		frappe.set_route("Workspaces", workspace_name);
		this.update_rail_active();
	},

	update_rail_active() {
		const current = (
			(frappe.workspace && frappe.workspace.current_page && frappe.workspace.current_page.name) ||
			""
		).toLowerCase();

		$(".st-rail-item").removeClass("active");
		$(".st-rail-item").each(function () {
			const ws = $(this).data("workspace");
			if (ws && ws.toLowerCase() === current) {
				$(this).addClass("active");
			}
		});
	},

	toggle_rail_visibility() {
		if (!this.$rail) return;

		const sidebar_visible = $(".layout-side-section").is(":visible");
		const page = frappe.container?.page?.page;
		const hide = page?.hide_sidebar;

		if (sidebar_visible && !hide) {
			this.$rail.show();
			$("body").addClass("st-dual-sidebar");
		} else {
			this.$rail.hide();
			$("body").removeClass("st-dual-sidebar");
		}
	},

	get_child_container_key($container) {
		// $container is a `.sidebar-child-item.nested-container` -- in the real
		// markup (frappe/public/js/frappe/views/workspace/workspace.js's
		// sidebar_item_container()) it is a SIBLING of the `.desk-sidebar-item`
		// row it belongs to, both direct children of the same
		// `.sidebar-item-container`. Key by that row's own link href (already
		// rewritten to its real route by SIDEBAR_HREF_FIXES below by the time
		// this runs) since it's unique and, unlike the row's label text,
		// stays stable even if two different entries happen to share a label.
		const $row = $container.siblings(".desk-sidebar-item").first();
		const href = $row.find("a.item-anchor").attr("href");
		if (href) return href;
		// Fallback for the flatter list-view-route tree shape, where a
		// top-level row has no guaranteed `a.item-anchor` wrapper -- key by
		// its visible label instead.
		const label = $row.find(".sidebar-item-label").first().text().trim();
		return label || null;
	},

	collapse_sidebar_children() {
		// Frappe can leave a stale `.layout-side-section` tree in the DOM
		// (zero-size, display:none ancestor) when navigating from a workspace
		// page into a child doctype list view — the old workspace page's
		// sidebar isn't removed, just hidden. An unscoped `.layout-side-
		// section` selector then matches BOTH trees, and `.selected` lookups
		// can land on the stale tree instead of the one actually on screen,
		// leaving the live sidebar's active row unstyled. Scope to the
		// visible tree only.
		const $section = $(".layout-side-section:visible");
		if (!$section.length) return;

		// Reset manually-opened memory the moment the active top-level
		// workspace changes (see _manually_opened's own comment above) — this
		// is what makes a fresh arrival at e.g. PR start fully collapsed
		// instead of showing every branch anyone expanded earlier in the
		// session. Must run before the two collapse loops below, which read
		// _manually_opened to decide what to keep open.
		const current_root = this.get_current_root_name($section);
		if (current_root && current_root !== this._last_manual_root) {
			this._manually_opened.clear();
			this._collapsed_roots.clear();
			this._last_manual_root = current_root;
		}

		// Start from fully collapsed, regardless of what core (or a stale
		// previous click) left open -- EXCEPT an entry the user just manually
		// expanded via its own drop-icon chevron (see _manually_opened above
		// and the click listener in listen_for_changes()): that one entry's
		// nested-container must survive this and every later re-run, not
		// just the single frame between the click and this function's next
		// invocation (which is what made the chevron look broken before).
		$section.find(".sidebar-child-item.nested-container").each(function () {
			const $container = $(this);
			const key = saas_theme.sidebar.get_child_container_key($container);
			if (key && saas_theme.sidebar._manually_opened.has(key)) {
				$container.removeClass("hidden");
			} else {
				$container.addClass("hidden");
			}
		});

		// The flat list-view tree's child wrapper (see the fallback branch
		// below) is a plain `.sidebar-child-item` sibling with NO
		// `nested-container` class, so the line above never touches it —
		// collapse it here too, or a previously-expanded workspace stays
		// expanded after switching to a different one.
		$section.find(".sidebar-child-item:not(.nested-container)").each(function () {
			const $container = $(this);
			const key = saas_theme.sidebar.get_child_container_key($container);
			if (key && saas_theme.sidebar._manually_opened.has(key)) {
				$container.removeClass("hidden");
			} else {
				$container.addClass("hidden");
			}
		});

		// Core always builds a sidebar page's href as "/app/" + slug(item.title)
		// (see workspace.js's sidebar_item_container()), never slug(item.name).
		// A child workspace page's own route is slug(its *name*, e.g. "PR
		// Dashboard" -> "/app/pr-dashboard"), so whenever a page's display
		// title differs from its name's slug, core points the link at the
		// wrong place. Two different real-world cases, both confirmed live:
		//   - The page is a thin stub (just a header, no real content) that
		//     exists only to front a doctype's list view — e.g. "Members" and
		//     "Sevaks" should go straight to the Member / Employee list, not
		//     to an empty "PR Members" stub page. ("Sevaks" -> Employee
		//     confirmed via the PR Workspace's shortcuts config: link_to
		//     "Employee", no stats_filter.)
		//   - The page is a real destination in its own right (populated
		//     dashboard, or a placeholder meant to be filled in later) and
		//     should go to its own slug(name) route instead — e.g.
		//     "Dashboard" (silently resolves to the unrelated generic
		//     "Dashboard" doctype list under core's broken slug(title) href)
		//     and "Reports"/"Settings" (plain 404) all belong at their own
		//     "/app/pr-<slug>" page.
		// Clicking a 404 pops core's "Page not found" modal, whose backdrop
		// dims the whole sidebar; the "Dashboard" case is worse since it
		// silently lands on a real but wrong page instead of erroring.
		// Do this before the .selected lookup below, since the fallback route
		// match needs the corrected href to find these items.
		const SIDEBAR_HREF_FIXES = {
			"/app/dashboard": "/app/pr-dashboard",
			"/app/members": "/app/member",
			// User-confirmed destination, not just core's own route: the
			// "Open" filter is the view PR's Events shortcut is meant to land
			// on, per the user's own captured link.
			"/app/events": "/app/event?status=Open",
			"/app/sevaks": "/app/employee",
			"/app/email-newsletter": "/app/newsletter",
			// "/app/reports" and "/app/settings" used to collide with PR's own
			// dedicated "PR Reports"/"PR Settings" workspaces, so this table
			// redirected them there. Those records were since removed as
			// duplicate-title cleanup and their real content now lives on the
			// plain-named keeper, which sits at exactly this slug already -
			// so no rewrite is needed here any more.

			// Same core bug (href built from slug(title) instead of
			// slug(name)), caught across every workspace by diffing all
			// 115 sidebar links against the real Workspace/DocType/Page
			// routes that exist. Each of these child workspaces has a
			// `name` prefixed by its parent chain (e.g. "PR Add Member",
			// "General Settings MDM Trusts"), so its title-derived href
			// never matches its own real route.
			//
			// These five (Add Member, Member Data Upload, Zone/Group
			// Manager, Email Template, Sabha Management) don't have their
			// own workspace page at all - "PR Add Member" etc. are plain
			// placeholder names with no real route behind them. The user
			// supplied the actual destination each one is meant to open
			// (captured from its own "New"/list page), so these point
			// there directly instead of at a dead "pr-*" workspace.
			"/app/add-member": "/app/member/new",
			"/app/event-attendance": "/app/pr-event-attendance",
			"/app/member-data-upload": "/app/data-import/new",
			"/app/zone-manager": "/app/zone",
			"/app/group-manager": "/app/group",
			"/app/email-templates": "/app/email-template",
			"/app/sabha-management": "/app/sabha/view/list",
			// "/app/team-leaders" and "/app/seva-events" used to redirect to
			// "Volunteers Team Leaders"/"Volunteers Seva Events", since removed
			// as duplicate-title cleanup; the real content now lives on the
			// plain-named keeper at this same slug, so no rewrite is needed.
			// User-requested destinations: skip the thin stub workspace page
			// entirely and land straight on the real listing these items are
			// meant to open (same direct-destination pattern as Add Member
			// above), rather than on an intermediate workspace whose own
			// shortcut still pointed at the generic (non-Gurukul) Donation
			// doctype.
			"/app/donations": "/app/gurukul-donation",
			"/app/donor-list": "/app/donor",
			"/app/donation-categories": "/app/accounting-donation-categories",
			// "/app/donation-subcategories" and "/app/donation-sub-sub-categories"
			// used to redirect to "Accounting Donation Subcategories"/"...Sub-sub
			// Categories", since removed as duplicate-title cleanup; the real
			// content now lives on the plain-named keeper at this same slug.
			"/app/central-team-workspace": "/app/bal-sanskar-admin",
			"/app/polls": "/app/central-team-workspace-polls",
			"/app/centres": "/app/center-details",
			"/app/central-team-calendar": "/app/education-calendar",
			"/app/principal-workspace": "/app/balsankar-principal",
			"/app/centre-set-up": "/app/center-setup",
			"/app/principal-calendar": "/app/center-calendar",
			"/app/principal-kpis": "/app/center-kpis",
			"/app/principal-dashboard": "/app/principal-workspace-dashboard",
			"/app/family-sign-ups": "/app/principal-workspace-family-sign-ups",
			"/app/teacher-workspace": "/app/balsankar-teacher",
			"/app/trusts": "/app/general-settings-mdm-trusts",
			"/app/countries": "/app/general-settings-mdm-countries",
			"/app/regions": "/app/general-settings-mdm-regions",
			"/app/branches": "/app/general-settings-mdm-branches",
			"/app/zones": "/app/general-settings-mdm-zones",
			"/app/groups": "/app/general-settings-mdm-groups",
			"/app/sevak-departments": "/app/general-settings-mdm-sevak-departments",
			"/app/bhajan-list": "/app/general-settings-mdm-bhajan-list",
			"/app/scriptures": "/app/general-settings-mdm-scriptures",
			"/app/niyams": "/app/general-settings-mdm-niyams",
			// "/app/member-skills" used to redirect to "General Settings MDM
			// Member Skills", since removed as duplicate-title cleanup; the
			// real content now lives on the plain-named keeper at this slug.
			"/app/qualifications": "/app/general-settings-mdm-qualifications",
			"/app/years": "/app/general-settings-mdm-years",
			"/app/relations": "/app/general-settings-mdm-relations",
			"/app/mdm-donation-categories": "/app/general-settings-mdm-donation-categories",
			"/app/mdm-sms-templates": "/app/general-settings-mdm-sms-templates",
			"/app/mdm-email-templates": "/app/general-settings-mdm-email-templates",
			"/app/document-templates": "/app/general-settings-mdm-document-templates",
			// "/app/mdm-donation-subcategories" and
			// "/app/mdm-donation-sub-sub-categories" used to redirect to
			// "General Settings MDM Donation Subcategories"/"...Sub-sub
			// Categories", since removed as duplicate-title cleanup; the real
			// content now lives on the plain-named keeper at this same slug.
		};
		for (const [broken, real] of Object.entries(SIDEBAR_HREF_FIXES)) {
			$section.find(`a.item-anchor[href="${broken}"]`).attr("href", real);
		}
		// sg_desk's own nav (desk_sidebar.js) decides which row is `.selected`
		// by reading each anchor's live href, not a slug computed once at
		// build time -- so it has to be told to re-check right after the
		// rewrite above, since nothing else re-fires it when an href changes
		// without the page itself navigating.
		if (window.sg_desk && sg_desk.refresh_selected) {
			sg_desk.refresh_selected($section.get(0));
		}

		let $selected = $section.find(".sidebar-item-container .selected").first();

		if (!$selected.length && this._last_clicked_root_name) {
			// Core only ever marks the top-level workspace entry `.selected`,
			// and only while viewing that workspace's own dashboard route —
			// it never runs that logic for a plain doctype list view (e.g.
			// navigating PR -> Members lands on "/app/member"). So the live
			// tree can have no `.selected` anywhere even though a workspace
			// really is "active". Matching by route doesn't work either: a
			// sidebar child item's own `href` (e.g. "/app/pr-members") is
			// its nested-workspace-page slug, not the real route core
			// actually navigates to when the item is a shortcut to a
			// doctype list (e.g. "/app/member") — the two can differ, so
			// there's no reliable static mapping from the current URL back
			// to a sidebar item. Instead, remember which top-level entry's
			// descendant was last clicked (see the delegated handler in
			// listen_for_changes()) and re-apply the highlight to it, so it
			// gets the same treatment as the main nav.
			const $root_container = $section.find(
				`.sidebar-item-container[item-name="${window.CSS && CSS.escape ? CSS.escape(this._last_clicked_root_name) : this._last_clicked_root_name}"]`
			);
			if ($root_container.length) {
				$root_container.children(".desk-sidebar-item").first().addClass("selected");
				$selected = $section.find(".sidebar-item-container .selected").first();
			} else {
				// Plain doctype list-view routes (e.g. "/app/member") render a
				// completely different, flatter sidebar than a workspace's own
				// dashboard route: top-level entries are bare `.desk-sidebar-
				// item`s with no `.sidebar-item-container` wrapper and no
				// `item-name` attribute at all (confirmed live: 0 such
				// containers on this tree vs. 115+ on the dashboard tree for
				// the same workspace) — so there's nothing to look up by that
				// attribute here. Match by the entry's own visible label
				// instead; it's the same string core used to build item-name
				// from in the first place, so the remembered root name still
				// identifies it. There's no nested-container chain to reveal
				// in this flat tree, so just highlighting the flat row is
				// half the fix — it also needs its own direct children
				// revealed, same as the dashboard tree's $root.children(...)
				// step below. That sibling here is a plain `.sidebar-child-
				// item` with no `nested-container` class and no drop-icon to
				// sync (its chevron rotation is pure CSS keyed off
				// `.hidden`, unlike the dashboard tree's broken "#small-up"
				// icon id, which needs a manual href swap).
				const root_name = this._last_clicked_root_name;
				const $flat_item = $section
					.find(".desk-sidebar-item.standard-sidebar-item")
					.filter(function () {
						return $(this).find(".sidebar-item-label").first().text().trim() === root_name;
					})
					.first();
				$flat_item.addClass("selected");
				$flat_item.next(".sidebar-child-item").removeClass("hidden");
			}
		}
		if ($selected.length) {
			const $own_container = $selected.closest(".sidebar-item-container");
			const $ancestor_containers = $own_container.parents(".sidebar-item-container");
			// The top-level workspace entry itself (e.g. "PR"): the outermost
			// `.sidebar-item-container`, whether that's an ancestor of the
			// selected item (selected is some nested page) or the selected
			// item's own container (the workspace entry itself is selected).
			const $root = $ancestor_containers.length ? $ancestor_containers.last() : $own_container;

			// _last_manual_root (above) only resets _manually_opened when the
			// ACTIVE ROOT CHANGES — e.g. leaving PR for a different workspace.
			// It does nothing when the user simply re-opens PR's own top-level
			// page after having clicked chevrons on PR's children earlier in
			// the same visit (root never changed, so those stayed "manually
			// opened" forever) — confirmed live: click into a few PR sub-
			// branches, navigate back to PR's own dashboard, and every branch
			// anyone ever expanded this visit reappears, instead of the
			// "fresh arrival starts fully collapsed" behavior described above.
			// Fix: edge-trigger on the moment the TOP-LEVEL entry itself
			// becomes the selected page (not just "is still the active root"),
			// since that's what "opening PR" actually means to the user. Track
			// the transition (not at the root entry -> at the root entry) so
			// this fires once per arrival and doesn't fight a chevron click
			// made while already parked on PR's own page.
			const is_root_entry_selected = $own_container.is($root);
			if (is_root_entry_selected && !this._was_at_root_entry) {
				this._manually_opened.clear();
				this._collapsed_roots.clear();
			}
			this._was_at_root_entry = is_root_entry_selected;

			// Always reveal the active workspace's own direct children list —
			// that's baseline navigation (PR -> Dashboard/Members/Events/...),
			// not a "sub" branch, even when core itself unhid nothing because
			// the selected page IS the top-level entry. Unless the user has
			// collapsed that entry (see _collapsed_roots): then keep the whole
			// branch shut, ancestor chain included.
			if (!this._collapsed_roots.has($root.attr("item-name"))) {
				$root.children(".sidebar-child-item.nested-container").removeClass("hidden");

				// Reveal the exact ancestor chain down to the true selected leaf,
				// for pages nested deeper than one level (e.g. an item under
				// Settings, under PR) — everything else stays collapsed.
				let $container = $selected.closest(".sidebar-child-item.nested-container");
				while ($container.length) {
					$container.removeClass("hidden");
					$container = $container.parent().closest(".sidebar-child-item.nested-container");
				}
			} else {
				$root.children(".sidebar-child-item.nested-container").addClass("hidden");
			}
		}

		// Sync every chevron to the visibility it now actually has.
		$section.find(".sidebar-child-item.nested-container").each(function () {
			const $use = $(this).siblings(".desk-sidebar-item").find(".drop-icon use");
			// Core's add_drop_icon() hardcodes a bare "#small-up" id, but this
			// Frappe version's loaded icon sprite only defines the prefixed
			// "icon-small-up" (same family as "icon-small-down"), so that ref
			// resolves to nothing and renders as an empty, glyph-less icon.
			// Use the id that actually exists in the loaded sprite instead.
			$use.attr("href", $(this).hasClass("hidden") ? "#es-line-down" : "#icon-small-up");
		});
	},

	observe_sidebar_rebuilds() {
		// Earlier versions of this re-resolved `.layout-side-section` each time
		// and attached a MutationObserver to THAT specific node, re-attaching
		// whenever the node's identity changed. That chased its own tail:
		// Frappe doesn't just rebuild the sidebar once — on a slow bench the
		// visible section can be wholesale replaced several times in the
		// seconds after navigation (workspace shortcuts/widgets finishing an
		// async load, then re-rendering), and a MutationObserver only reports
		// mutations inside the subtree it's attached to, never the removal of
		// that subtree's own root from ITS parent. So every replacement after
		// the first orphaned the observer, and since nothing but page-change /
		// sidebar_setup / form-refresh re-invoked this function (none of which
		// necessarily fire again for a later, internal re-render), the
		// orphaned observer silently stopped applying collapse_sidebar_
		// children()'s SIDEBAR_HREF_FIXES rewrite — confirmed live: the
		// "Members" link was correctly fixed moments after load, then
		// reverted to core's broken "/app/members" (404) a few seconds later
		// with no further event to catch it.
		//
		// Fix: observe a root that itself is never replaced — document.body —
		// instead of chasing the sidebar node's identity. This also means a
		// single observer, set up once, keeps working for the lifetime of the
		// page, regardless of how many times Frappe tears down and rebuilds
		// the sidebar underneath it, and `attributes`+`attributeFilter` covers
		// the case where an existing anchor's `href` is patched in place
		// rather than the node being replaced.
		if (!this._sidebar_observer) {
			let scheduled = false;
			this._sidebar_observer = new MutationObserver(() => {
				if (scheduled) return;
				scheduled = true;
				requestAnimationFrame(() => {
					scheduled = false;
					this.collapse_sidebar_children();
				});
			});

			// NOTE: attributeFilter intentionally covers more than "href". The
			// 10s-vs-20s flip-flop seen in testing (0 broken links after a 20s
			// wait, 9 broken after only 10s, on the SAME build) means the gap
			// isn't a one-time startup race -- it's that collapse_sidebar_
			// children() runs via this observer while the real sidebar section
			// is still invisible (freshly inserted but not yet shown), finds
			// `.layout-side-section:visible` empty, and does nothing; whatever
			// LATER flips it to visible is a class/style change on an ancestor,
			// not a childList or href mutation, so the old filter never saw a
			// second chance to re-run. Watching class/style too means that
			// visibility flip itself re-triggers the fix.
			this._sidebar_observer.observe(document.body, {
				childList: true,
				subtree: true,
				attributes: true,
				attributeFilter: ["href", "class", "style"],
			});
		}

		// Run once immediately too, in case the sidebar is already in its
		// final (but unfixed) state and no further mutation ever fires.
		this.collapse_sidebar_children();

		// Belt-and-suspenders, re-armed on EVERY call (page-change /
		// sidebar_setup / form-refresh), not just the first: the observer
		// above only fires on a DOM mutation, but on this slow bench the
		// sidebar can still look "visible" yet carry stale hrefs for a
		// window of several seconds with no qualifying mutation at all in
		// between (e.g. widgets finishing an async data load and
		// re-rendering their own content without touching the sidebar's
		// class/style/href). Re-run the fix on a plain timer for the 20s
		// after each navigation, which costs nothing on a page the fix
		// already applied cleanly (the inner check is a cheap no-op) but
		// closes any gap the observer misses.
		if (this._sidebar_poll_timer) clearInterval(this._sidebar_poll_timer);
		let ticks = 0;
		this._sidebar_poll_timer = setInterval(() => {
			this.collapse_sidebar_children();
			ticks += 1;
			if (ticks >= 40) clearInterval(this._sidebar_poll_timer);
		}, 500);
	},

	ensure_sidebar_content() {
		// If sidebar panel is visible but has no items, force a re-setup
		const $top = $(".body-sidebar .body-sidebar-top");
		if (!$top.length) return;

		const has_items = $top.find(".standard-sidebar-item").length > 0;
		if (has_items) return;

		// Try to find the right workspace for the current route
		const route = frappe.get_route();
		if (!route || !route.length) return;

		const entity = route.length >= 2 ? route[1] : route[0];
		if (!entity || !frappe.app.sidebar) return;

		// Check if entity maps to a workspace
		const sidebars = frappe.app.sidebar.get_workspace_sidebars
			? frappe.app.sidebar.get_workspace_sidebars(entity)
			: [];

		if (sidebars.length) {
			frappe.app.sidebar.setup(sidebars[0]);
		} else if (frappe.app.sidebar.sidebar_title) {
			// Re-setup current sidebar to force re-render
			frappe.app.sidebar.setup(frappe.app.sidebar.sidebar_title);
		}
	},

	listen_for_changes() {
		const me = this;

		// Remember which top-level workspace entry a sidebar click descended
		// from, so collapse_sidebar_children()'s fallback can re-apply the
		// "selected" highlight on routes core itself never marks (see its
		// comment above). Delegated on `document` so it survives the
		// sidebar DOM being torn down and rebuilt.
		//
		// Bound on the CAPTURE phase via a native listener, not jQuery's
		// (bubble-phase) $(document).on(): core's own sidebar link handling
		// calls stopPropagation() on the click before it bubbles back up to
		// document, so a bubble-phase delegated handler here never fires at
		// all (confirmed live: a bubble listener on document never saw the
		// click, while a capture listener always did). Capture runs on the
		// way DOWN to the target, before that stopPropagation happens, so it
		// can't be swallowed the same way.
		document.addEventListener(
			"click",
			function (e) {
				const anchor = e.target.closest(".layout-side-section a.item-anchor");
				if (anchor) {
					const $own_container = $(anchor).closest(".sidebar-item-container");
					const $ancestors = $own_container.parents(".sidebar-item-container");
					const $root_container = $ancestors.length ? $ancestors.last() : $own_container;
					const root_name = $root_container.attr("item-name");

					// Clicking a top-level entry that has a submenu while already
					// on its own page (e.g. "PR" while on /app/pr) toggles that
					// submenu instead of re-opening the same page. Coming from any
					// other page still navigates there, opened as before.
					if (
						root_name &&
						!$ancestors.length &&
						root_name === me._last_manual_root &&
						me._was_at_root_entry &&
						$own_container.children(".sidebar-child-item.nested-container").length
					) {
						e.preventDefault();
						e.stopPropagation();
						if (me._collapsed_roots.has(root_name)) {
							me._collapsed_roots.delete(root_name);
						} else {
							me._collapsed_roots.add(root_name);
						}
						me.collapse_sidebar_children();
						return;
					}

					if (root_name) me._last_clicked_root_name = root_name;
					return;
				}

				// A workspace's own dashboard page (e.g. "/app/pr") also lets you
				// click shortcut cards in the MAIN CONTENT area (not the sidebar)
				// to jump straight to a child page (e.g. PR's "Sevaks" shortcut ->
				// "/app/employee"). Those clicks never pass through the sidebar
				// anchor above, so `_last_clicked_root_name` was never set and
				// collapse_sidebar_children()'s fallback had nothing to highlight
				// -- unlike clicking the exact same destination from the sidebar
				// link itself, which does go through the branch above. Since core
				// already marks the CURRENT workspace's own sidebar entry
				// `.selected` while you're on its dashboard route (that's the one
				// case core's native highlighting does work), read that entry's
				// name here as the fallback root instead of re-deriving it from
				// the clicked element, which has no sidebar ancestor to read.
				// Shortcut cards on a workspace dashboard are plain
				// `<div class="widget shortcut-widget-box" role="link">`
				// elements, not real `<a>` tags, so don't require one here.
				if (!e.target.closest("a, .shortcut-widget-box")) return;
				const $native_selected = $(".layout-side-section")
					.filter(function () {
						return this.getClientRects().length > 0;
					})
					.find(".selected")
					.first();
				if (!$native_selected.length) return;
				const $container = $native_selected.closest(".sidebar-item-container");
				const root_name = $container.length
					? $container.attr("item-name")
					: $native_selected.find(".sidebar-item-label").first().text().trim();
				if (root_name) me._last_clicked_root_name = root_name;
			},
			true
		);

		// Core's own drop-icon click handler (add_drop_icon() in workspace.js)
		// toggles the sibling `.sidebar-child-item.nested-container`'s hidden
		// class directly, bound straight on the button with no
		// stopPropagation -- unlike the sidebar-link anchors handled above.
		// So a plain bubble-phase delegated listener here reliably fires
		// AFTER core's own (target handlers run before ancestors' during
		// bubbling), once the class has already been toggled, and can just
		// read the resulting state and persist it.
		// Also matches swaminarayan_gurukul_erp_app's own `.sg-desk-toggle`
		// button (desk_sidebar.js) — its own click handler is the same kind of
		// plain, unpersisted toggleClass("hidden") as core's drop-icon, on a
		// `.sidebar-child-item` sibling inside a `.sg-desk-item-wrap` instead of
		// a `.sidebar-item-container`, so it needs the exact same persistence.
		$(document).on("click", ".layout-side-section .drop-icon, .layout-side-section .sg-desk-toggle", function () {
			const $container = $(this)
				.closest(".sidebar-item-container, .sg-desk-item-wrap")
				.children(".sidebar-child-item")
				.first();
			if (!$container.length) return;

			// A top-level entry's chevron (e.g. PR's): collapse_sidebar_children()
			// force-reveals the active root's children on its next pass, so
			// record the choice in _collapsed_roots or the chevron snaps back.
			const $item = $(this).closest(".sidebar-item-container");
			if ($item.length && !$item.parents(".sidebar-item-container").length) {
				const root_name = $item.attr("item-name");
				if (root_name) {
					if ($container.hasClass("hidden")) {
						me._collapsed_roots.add(root_name);
					} else {
						me._collapsed_roots.delete(root_name);
					}
				}
			}

			const key = me.get_child_container_key($container);
			if (!key) return;
			if ($container.hasClass("hidden")) {
				me._manually_opened.delete(key);
			} else {
				me._manually_opened.add(key);
			}
		});

		$(document).on("page-change", () => {
			me.observe_sidebar_rebuilds();
			setTimeout(() => {
				me.ensure_sidebar_content();
				me.collapse_sidebar_children();
				me.observe_sidebar_rebuilds();
			}, 100);
		});

		$(document).on("form-refresh", () => {
			setTimeout(() => {
				me.ensure_sidebar_content();
				me.collapse_sidebar_children();
				me.observe_sidebar_rebuilds();
			}, 200);
		});
	},

	/* ============================================
	   USER MENU
	   ============================================ */

	setup_user_menu() {
		const $sidebar = $(".body-sidebar");
		const $user_btn = $sidebar.find(
			".dropdown-navbar-user .sidebar-user-button"
		);

		if (!$user_btn.length) return;

		$user_btn.removeAttr("onclick");
		$user_btn.off("click");

		$user_btn.on("click", (e) => {
			e.preventDefault();
			e.stopPropagation();
			this.toggle_user_menu();
		});

		if (!this._user_menu_doc_bound) {
			$(document).on("click.saas_user_menu", (e) => {
				if (
					!$(e.target).closest(".saas-user-menu").length &&
					!$(e.target).closest(".dropdown-navbar-user").length
				) {
					this.close_user_menu();
				}
			});
			this._user_menu_doc_bound = true;
		}
	},

	toggle_user_menu() {
		if ($(".saas-user-menu").length) {
			$(".saas-user-menu").remove();
			return;
		}
		this.show_user_menu();
	},

	close_user_menu() {
		$(".saas-user-menu").remove();
	},

	show_user_menu() {
		const user_fullname = frappe.session.user_fullname;
		const user_email = frappe.session.user_email;
		const user_avatar = frappe.avatar(frappe.session.user, "avatar-large");
		const version = frappe.boot.versions?.frappe
			? `v${frappe.boot.versions.frappe}`
			: "";

		const menu_items = [
			{ label: __("Integrations"), icon: "folder", href: "/app/installed-applications" },
			{ label: __("History"), icon: "clock", href: "/app/activity-log" },
			{ label: __("Upgrade to Pro"), star: true, action: "upgrade" },
			{ highlight: true, label: __("Update App"), action: "update" },
			{ divider: true },
			{ label: __("Logout"), icon: "logout", action: "logout" },
		];

		let items_html = "";
		menu_items.forEach((item) => {
			if (item.divider) {
				items_html += '<div class="saas-user-menu-divider"></div>';
			} else if (item.highlight) {
				items_html += `
					<a class="saas-user-menu-item highlight"
						${item.href ? `href="${item.href}"` : ""}
						data-action="${item.action || ""}">
						<span class="saas-menu-dot"></span>
						<span>${item.label}</span>
					</a>`;
			} else {
				items_html += `
					<a class="saas-user-menu-item"
						${item.href ? `href="${item.href}"` : ""}
						data-action="${item.action || ""}">
						${item.icon ? `<span class="saas-menu-icon">${frappe.utils.icon(item.icon, "sm")}</span>` : ""}
						${item.star ? '<span class="saas-menu-star">&#9734;</span>' : ""}
						<span>${item.label}</span>
					</a>`;
			}
		});

		const $menu = $(`
			<div class="saas-user-menu">
				<div class="saas-user-menu-header">
					<div class="saas-user-menu-avatar">${user_avatar}</div>
					<div class="saas-user-menu-info">
						<div class="saas-user-menu-name">${user_fullname}</div>
						<div class="saas-user-menu-email">${user_email}</div>
					</div>
				</div>
				<div class="saas-user-menu-divider"></div>
				<div class="saas-user-menu-items">${items_html}</div>
				${version ? `<div class="saas-user-menu-footer">${version} &middot; Terms &amp; Conditions</div>` : ""}
			</div>
		`);

		$(".body-sidebar").append($menu);

		$menu.find(".saas-user-menu-item").on("click", function (e) {
			const action = $(this).data("action");
			if (action) {
				e.preventDefault();
				saas_theme.sidebar.handle_menu_action(action);
				saas_theme.sidebar.close_user_menu();
			}
		});
	},

	handle_menu_action(action) {
		switch (action) {
			case "logout":
				frappe.app.logout();
				break;
			case "upgrade":
				frappe.msgprint(__("Upgrade to Pro is not available yet."));
				break;
			case "update":
				frappe.msgprint(__("App is up to date."));
				break;
		}
	},
};

// Patch immediately at script load (covers the common case where
// frappe.views.Workspace is already defined by the time this file runs);
// the two call sites in the $(document).ready block above cover the rest.
saas_theme.sidebar.patch_make_sidebar_for_sync_collapse();

/* ============================================
   ATTACHMENT ENHANCEMENTS
   ============================================ */

saas_theme.attachments = {
	ext_map: {
		pdf:  { label: "PDF",  cls: "st-pdf" },
		doc:  { label: "DOC",  cls: "st-doc" },
		docx: { label: "DOC",  cls: "st-doc" },
		xls:  { label: "XLS",  cls: "st-xls" },
		xlsx: { label: "XLS",  cls: "st-xls" },
		csv:  { label: "CSV",  cls: "st-xls" },
		png:  { label: "PNG",  cls: "st-img" },
		jpg:  { label: "JPG",  cls: "st-img" },
		jpeg: { label: "JPG",  cls: "st-img" },
		gif:  { label: "GIF",  cls: "st-img" },
		svg:  { label: "SVG",  cls: "st-img" },
		webp: { label: "IMG",  cls: "st-img" },
		zip:  { label: "ZIP",  cls: "st-zip" },
		gz:   { label: "GZ",   cls: "st-zip" },
		rar:  { label: "RAR",  cls: "st-zip" },
		"7z": { label: "7Z",   cls: "st-zip" },
		js:   { label: "JS",   cls: "st-code" },
		py:   { label: "PY",   cls: "st-code" },
		json: { label: "JSON", cls: "st-code" },
		html: { label: "HTML", cls: "st-code" },
		css:  { label: "CSS",  cls: "st-code" },
		txt:  { label: "TXT",  cls: "st-file" },
		ppt:  { label: "PPT",  cls: "st-doc" },
		pptx: { label: "PPT",  cls: "st-doc" },
	},

	init() {
		this.listen();
	},

	get_file_info(filename) {
		if (!filename) return { label: "FILE", cls: "st-file" };
		const ext = filename.split(".").pop().toLowerCase();
		return this.ext_map[ext] || { label: ext.substring(0, 4).toUpperCase(), cls: "st-file" };
	},

	enhance_all() {
		const me = this;
		$(".form-sidebar .attachment-row:not(.st-enhanced)").each(function () {
			me.enhance_row($(this));
		});
	},

	enhance_row($row) {
		const $pill = $row.find(".data-pill");
		if (!$pill.length) return;

		const $label_link = $pill.find(".attachment-file-label");
		if (!$label_link.length) return;

		$row.addClass("st-enhanced");

		const file_url = $label_link.attr("href") || "";
		const filename = $label_link.attr("title") || $label_link.text().trim();
		const file_info = this.get_file_info(filename);

		const $lock_icon = $pill.find(".attachment-icon");
		const lock_use = $lock_icon.find("use");
		const lock_href_attr = lock_use.length ? lock_use.attr("href") : "";
		const is_private = lock_href_attr === "#es-line-lock";
		const lock_href = $lock_icon.attr("href") || "";

		const $remove = $pill.find(".remove-btn").clone(true);
		const escaped_name = frappe.utils.escape_html(filename);
		const escaped_url = frappe.utils.escape_html(file_url);

		// Replace entire pill content with clean structure
		$pill.empty().addClass("st-attach-card").append(`
			<div class="st-file-icon ${file_info.cls}">${file_info.label}</div>
			<div class="st-attach-details">
				<a class="st-attach-name" href="${escaped_url}" target="_blank" title="${escaped_name}">${escaped_name}</a>
				<span class="st-attach-lock">
					<a href="${frappe.utils.escape_html(lock_href)}" style="color:inherit;text-decoration:none">${is_private ? "Private" : "Public"}</a>
				</span>
			</div>
		`);
		if ($remove.length) {
			$pill.append($remove);
		}
	},

	listen() {
		const me = this;
		const debounced = frappe.utils.debounce(() => me.enhance_all(), 150);

		// Catch form loads
		$(document).on("form-refresh", () => setTimeout(debounced, 300));
		$(document).on("page-change", () => setTimeout(debounced, 500));

		// Observe entire body for attachment rows appearing
		const observer = new MutationObserver(debounced);
		observer.observe(document.body, { childList: true, subtree: true });
	},
};
