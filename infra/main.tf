###############################################################################
# HYPOTHETICAL deployment sketch — illustrative, not applied.
#
# Topology: ALB -> ECS Fargate (frontend + backend tasks) -> RDS Postgres.
# The same two images from docker-compose.yml are pushed to ECR and run as
# Fargate services, so local and cloud run identical artifacts.
#
# Trimmed for brevity: VPC/subnets/NAT, IAM task roles, security groups, ACM
# certs, and autoscaling policies are referenced but not fully expanded.
###############################################################################

terraform {
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = "ap-south-1"
}

# --- Data store -------------------------------------------------------------
# Managed Postgres instead of a self-run container: backups, patching and
# failover stop being our problem. db.t4g.micro is plenty for a few dozen URLs.
resource "aws_db_instance" "uptime" {
  identifier             = "uptime-monitor-db"
  engine                 = "postgres"
  engine_version         = "16"
  instance_class         = "db.t4g.micro"
  allocated_storage      = 20
  db_name                = "uptime"
  username               = "uptime"
  password               = var.db_password # sourced from AWS Secrets Manager in practice
  skip_final_snapshot    = true
  vpc_security_group_ids = [aws_security_group.db.id]
  db_subnet_group_name   = aws_db_subnet_group.private.name
}

# --- Images -----------------------------------------------------------------
resource "aws_ecr_repository" "backend" {
  name = "uptime-monitor/backend"
}

resource "aws_ecr_repository" "frontend" {
  name = "uptime-monitor/frontend"
}

# --- Compute ----------------------------------------------------------------
resource "aws_ecs_cluster" "main" {
  name = "uptime-monitor"
}

resource "aws_ecs_task_definition" "backend" {
  family                   = "uptime-backend"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "512"
  execution_role_arn       = aws_iam_role.task_execution.arn

  container_definitions = jsonencode([{
    name      = "backend"
    image     = "${aws_ecr_repository.backend.repository_url}:latest"
    essential = true
    portMappings = [{ containerPort = 8080 }]
    environment = [
      { name = "PORT", value = "8080" },
      { name = "CHECK_INTERVAL_MS", value = "60000" },
    ]
    secrets = [
      { name = "DATABASE_URL", valueFrom = aws_secretsmanager_secret.db_url.arn },
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = "/ecs/uptime-backend"
        "awslogs-region"        = "ap-south-1"
        "awslogs-stream-prefix" = "ecs"
      }
    }
  }])
}

# NOTE: the scheduler lives in-process, so the backend service is pinned to a
# single task. Scaling it to N would ping every URL N times per minute. The
# first real scaling step is to split the checker into its own service and hand
# out work via a queue or a Postgres advisory lock — see README.
resource "aws_ecs_service" "backend" {
  name            = "backend"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.backend.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.app.id]
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.backend.arn
    container_name   = "backend"
    container_port   = 8080
  }
}

# --- Edge -------------------------------------------------------------------
# ALB fronts both services: /api/* -> backend target group, everything else
# -> the nginx/frontend task.
resource "aws_lb" "main" {
  name               = "uptime-monitor-alb"
  load_balancer_type = "application"
  subnets            = aws_subnet.public[*].id
  security_groups    = [aws_security_group.alb.id]
}

resource "aws_lb_listener_rule" "api" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 100

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.backend.arn
  }

  condition {
    path_pattern {
      values = ["/api/*"]
    }
  }
}

variable "db_password" {
  type      = string
  sensitive = true
}
