use personal_library::auth::service::AuthService;
use personal_library::db::DbPools;

#[tokio::test]
async fn bootstrap_invite_login_rotate_and_replay_detection() {
    let pools = DbPools::connect_in_memory().await.unwrap();
    let svc = AuthService::new(
        pools,
        "jwt-secret-key-with-more-than-thirty-two-bytes".into(),
        Some("boot-123".into()),
    );

    // 1. Bootstrap admin once; second attempt must fail
    let admin = svc
        .bootstrap_admin("boot-123", "admin", "admin@example.com", "StrongPass123!")
        .await
        .unwrap();
    assert_eq!(admin.role, "admin");
    assert!(svc
        .bootstrap_admin("boot-123", "admin2", "a2@example.com", "StrongPass123!")
        .await
        .is_err());

    // 2. Create one-time invitation and register member
    let invite_code = svc.create_invitation(&admin.id, "member", 24).await.unwrap();
    let member = svc
        .register_with_invite(&invite_code, "alice", "alice@example.com", "AlicePass123!")
        .await
        .unwrap();
    assert_eq!(member.role, "member");
    // Reusing invite code must fail
    assert!(svc
        .register_with_invite(&invite_code, "bob", "bob@example.com", "BobPass123!")
        .await
        .is_err());

    // 3. Login -> Refresh rotation -> Old refresh token reuse revokes session
    let login_res = svc
        .login("alice", "AlicePass123!", "dev-1", "iPhone Safari")
        .await
        .unwrap();
    let rotated = svc.refresh(&login_res.refresh_token).await.unwrap();
    assert_ne!(rotated.refresh_token, login_res.refresh_token);

    // Replaying old refresh token fails and revokes the rotated session too
    assert!(svc.refresh(&login_res.refresh_token).await.is_err());
    assert!(svc.refresh(&rotated.refresh_token).await.is_err());
}
