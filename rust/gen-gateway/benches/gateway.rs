use axum::body::Body;
use criterion::{criterion_group, criterion_main, Criterion};
use http::{Request, StatusCode};
use pollinations_gen_gateway::{app, config::Config};
use tower::ServiceExt;

fn bench_health(c: &mut Criterion) {
    let runtime = tokio::runtime::Runtime::new().expect("tokio runtime");
    let config = Config::new(
        "127.0.0.1:0".parse().expect("socket address"),
        "http://127.0.0.1:9",
        "http://127.0.0.1:9",
        None,
    )
    .expect("test config");
    let app = app(config);

    c.bench_function("healthz", |bencher| {
        bencher.iter(|| {
            let response = runtime
                .block_on(
                    app.clone().oneshot(
                        Request::builder()
                            .uri("/healthz")
                            .body(Body::empty())
                            .expect("request"),
                    ),
                )
                .expect("response");
            assert_eq!(response.status(), StatusCode::OK);
        });
    });
}

criterion_group!(benches, bench_health);
criterion_main!(benches);
