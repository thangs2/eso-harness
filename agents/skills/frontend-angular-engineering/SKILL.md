---
name: frontend-angular-engineering
description: ESO Angular 22 engineering standard — standalone, OnPush, signals, typed forms, routing, CSS architecture, API client usage, and build/typecheck gates. Use when adding/changing Angular code in eso/ui.
---

# frontend-angular-engineering

## 1. Component

- **Bắt buộc tách 3 file `.ts` / `.html` / `.scss`** (`templateUrl` + `styleUrl`) cho mọi page và component Angular; **không** viết inline `template:` hoặc `styles:`.
- Standalone component; `ChangeDetectionStrategy.OnPush`.
- State bằng `signal/computed`; input mới dùng `input()` signal, không `@Input` + `computed` (computed không track plain input).
- Không logic nặng trong template; đưa sang computed/method nhỏ.
- Không `any`; strict template.

## 2. Forms

- Form mới dùng typed reactive forms.
- `ngModel` chỉ cho form tối giản/legacy.
- Validation hiển thị cạnh control; error không đổi layout.

## 3. Routing + data

- Route lazy; auth guard; interceptor gắn Authorization.
- Dùng API client tập trung; không `fetch` rải rác.
- URL state (consumer, trace, tab) phải sync qua query params.

## 4. CSS architecture

- Component-scoped CSS; global chỉ tokens/reset/utility.
- Không patch chồng bằng selector `!important`/`::ng-deep` trừ Material overlay.
- Không copy style giữa page; dùng token + class contract.
- Xoá CSS chết khi refactor.

## 5. Verify

```bash
cd eso/ui
bun run typecheck
bun run build:ng
bun test test/
```

Build fail hoặc typecheck fail ⇒ CRITICAL.

Angular code quality = 15 điểm trong rubric tổng.


## 6. SOLID + bounded context (Angular idiomatic)

- **SRP theo bounded context**, không theo số dòng. Một service chỉ sở hữu một nhóm use case
  (profile, lifecycle, reconciliation…). Không thêm method domain mới vào service đã gánh ≥2 domain.
- **ISP**: consumer chỉ inject gateway/service nó dùng. Không inject God service để lấy 1 method.
- **DIP**: HTTP gateway là `InjectionToken`/interface; store và page không gọi `fetch`/`HttpClient`.
- **OCP/LSP**: mở rộng bằng strategy/input, không sửa switch trung tâm cho từng consumer đặc thù.
- Không hard cap LOC; hard cap tạo split giả và che coupling thật.

## 7. Signals, forms, routing

- input/output mới dùng `input()`, `output()`, `model()`; state dẫn xuất dùng `computed()`.
- Form mới dùng typed reactive form; **cấm** `$any($event.target)` — viết handler có type.
- **Cấm** `globalThis.confirm|alert|prompt` và `window.confirm|alert|prompt`; dùng dialog component.
- Route nặng dùng `loadComponent`; đổi route phải sync QC test đang assert shape cũ.
- URL state (`?status=`, `?consumer=`) sync qua `Router.navigate(..., { queryParamsHandling: 'merge', replaceUrl: true })`.
- Store/domain thuần có unit test `bun test`; mock gateway theo DIP.
