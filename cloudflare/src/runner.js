/**
 * Cloudflare Container 바인딩. Lite(1/16 vCPU, 256 MiB)로 충분합니다.
 *
 * 컨테이너의 일은 `colab run` 을 실행하는 것뿐이고, Colab 쪽 터널이 Worker KV
 * 에 등록되면 스스로 종료합니다. 세션은 Colab 이 `--keep` 으로 유지합니다.
 *
 * sleepAfter 는 "마지막 요청 후 얼마나 있다 잠들지"입니다. 기동이 끝나면
 * 컨테이너가 할 일이 없으므로 짧게 잡아도 됩니다.
 */

import { Container } from "cloudflare:workers";

export class ColabRunner extends Container {
  defaultPort = 8080;
  sleepAfter = "3m";

  constructor(ctx, env) {
    super(ctx, env);
    this.envVars = {
      WORKER_URL: env.SELF_URL || "",
      WORKER_ADMIN_TOKEN: env.ADMIN_TOKEN || "",
      COLAB_TOKEN_JSON: env.COLAB_TOKEN_JSON || "",
      OPENAI_API_KEY: env.OPENAI_API_KEY || "",
      COLAB_GPU: env.COLAB_GPU || "T4",
      COLAB_SESSION: "camille",
    };
  }
}
